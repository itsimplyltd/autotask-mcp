// The shared required-fields helper (src/utils/required-fields.ts). Fictional
// field metadata only.

import {
  RequiredFieldsChecker,
  describeFieldCheck,
  humaniseFieldName,
  UNCHECKED_NOTE,
} from '../src/utils/required-fields';
import type { FieldInfo } from '../src/services/picklist.cache';
import { Logger } from '../src/utils/logger';

const logger = new Logger('error');

const field = (over: Partial<FieldInfo> & { name: string }): FieldInfo => ({
  dataType: 'string',
  isRequired: false,
  isReadOnly: false,
  isQueryable: true,
  isReference: false,
  isPickList: false,
  ...over,
});

const FIELDS: FieldInfo[] = [
  field({ name: 'id', isRequired: true, isReadOnly: true }),
  field({ name: 'companyName', isRequired: true }),
  field({ name: 'companyType', isRequired: true, isPickList: true, picklistValues: [
    { value: '1', label: 'Customer', isActive: true },
    { value: '2', label: 'Lead', isActive: true },
    { value: '9', label: 'Retired type', isActive: false },
  ] }),
  field({ name: 'phone', label: 'Main Phone' }),
  field({ name: 'createDate', isRequired: true, isReadOnly: true }),
];

const make = (fetchFields: jest.Mock, now = () => Date.now()) =>
  new RequiredFieldsChecker(fetchFields, logger, 1000, now);

describe('RequiredFieldsChecker.check', () => {
  it('reports a missing required field by label and name, ignoring id and read-only fields', async () => {
    const checker = make(jest.fn(async () => FIELDS));
    const result = await checker.check('Companies', { companyType: 1 });
    expect(result.checked).toBe(true);
    expect(result.missing).toEqual([{ name: 'companyName', label: 'Company Name' }]);
    expect(describeFieldCheck(result)).toEqual(['Missing required field: Company Name (companyName).']);
  });

  it('treats a blank string as missing', async () => {
    const checker = make(jest.fn(async () => FIELDS));
    const result = await checker.check('Companies', { companyName: '   ', companyType: 1 });
    expect(result.missing.map((m) => m.name)).toEqual(['companyName']);
  });

  it('flags a picklist value that is not in the list, and one that is inactive', async () => {
    const checker = make(jest.fn(async () => FIELDS));
    const notThere = await checker.check('Companies', { companyName: 'Acme', companyType: 5 });
    expect(notThere.invalid).toHaveLength(1);
    expect(notThere.invalid[0]).toMatchObject({ name: 'companyType', value: 5, reason: 'not in the picklist' });
    expect(notThere.invalid[0]?.valid).toEqual(['1 = Customer', '2 = Lead']);

    const inactive = await checker.check('Companies', { companyName: 'Acme', companyType: 9 });
    expect(inactive.invalid[0]).toMatchObject({ reason: 'inactive' });
    expect(describeFieldCheck(inactive)[0]).toMatch(/Company Type \(companyType\).*inactive/);
  });

  it('accepts a valid active picklist value', async () => {
    const checker = make(jest.fn(async () => FIELDS));
    const result = await checker.check('Companies', { companyName: 'Acme', companyType: '2' });
    expect(result).toMatchObject({ checked: true, missing: [], invalid: [], unknown: [] });
  });

  it('flags fields the entity does not have, except ignored keys and when unknown checking is off', async () => {
    const checker = make(jest.fn(async () => FIELDS));
    const base = { companyName: 'Acme', companyType: 1 };
    expect((await checker.check('Companies', { ...base, colour: 'red' })).unknown).toEqual(['colour']);
    expect((await checker.check('Companies', { ...base, colour: 'red' }, { ignoreKeys: ['colour'] })).unknown).toEqual([]);
    expect((await checker.check('Companies', { ...base, colour: 'red' }, { checkUnknown: false })).unknown).toEqual([]);
    expect(describeFieldCheck(await checker.check('Companies', { ...base, colour: 'red' }))).toEqual([
      'Unknown field: colour is not a field Autotask has on this record.',
    ]);
  });

  it('uses the field label when Autotask gives one', async () => {
    const checker = make(jest.fn(async () => [field({ name: 'phone', label: 'Main Phone', isRequired: true })]));
    expect((await checker.check('Companies', {})).missing).toEqual([{ name: 'phone', label: 'Main Phone' }]);
  });

  it('fails soft when the metadata call fails: says it could not check and invents no rules', async () => {
    const checker = make(jest.fn(async () => { throw new Error('429 slow down'); }));
    const result = await checker.check('Companies', {});
    expect(result).toEqual({ checked: false, missing: [], invalid: [], unknown: [], note: UNCHECKED_NOTE });
    expect(describeFieldCheck(result)).toEqual([]);
  });

  it('does not cache a failure: the next call retries', async () => {
    const fetchFields = jest.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(FIELDS);
    const checker = make(fetchFields);
    expect((await checker.check('Companies', {})).checked).toBe(false);
    expect((await checker.check('Companies', {})).checked).toBe(true);
    expect(fetchFields).toHaveBeenCalledTimes(2);
  });

  it('caches per entity and refetches after the TTL', async () => {
    let t = 1_000_000;
    const fetchFields = jest.fn(async () => FIELDS);
    const checker = make(fetchFields, () => t);
    await checker.check('Companies', {});
    await checker.check('Companies', { companyName: 'x' });
    expect(fetchFields).toHaveBeenCalledTimes(1);
    await checker.check('Contacts', {});
    expect(fetchFields).toHaveBeenCalledTimes(2);
    t += 1001;
    await checker.check('Companies', {});
    expect(fetchFields).toHaveBeenCalledTimes(3);
  });
});

describe('humaniseFieldName', () => {
  it.each([
    ['companyName', 'Company Name'],
    ['companyID', 'Company ID'],
    ['address1', 'Address 1'],
    ['isActive', 'Is Active'],
  ])('%s -> %s', (name, label) => expect(humaniseFieldName(name)).toBe(label));
});
