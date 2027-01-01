// Contract milestone create and update.
//
// A milestone set to Ready to Bill puts its amount into billing, so reaching that status, or
// changing the amount once there, needs confirmReadyToBill. An update reads the milestone first
// (wrong contract and already Billed are refused), sends only what differs, and reads it back.

import { AutotaskRateLimitError } from '../services/autotask-http.js';

type Args = Record<string, any>;

export const MILESTONE_CREATE_FIELDS: readonly string[] = [
  'contractID', 'title', 'description', 'amount', 'dateDue', 'status', 'isInitialPayment',
  'billingCodeID', 'organizationalLevelAssociationID',
];
export const MILESTONE_UPDATE_FIELDS: readonly string[] = [
  'title', 'description', 'amount', 'dateDue', 'status', 'billingCodeID',
];

const IN_PROGRESS = 1;
const READY_TO_BILL = 2;
const BILLED = 3;

export interface ContractMilestoneService {
  getContractMilestone(id: number): Promise<any>;
  createContractMilestone(milestone: Args): Promise<number>;
  updateContractMilestone(contractID: number, id: number, changes: Args): Promise<void>;
}

/** A change that was not sent because the person has not confirmed it. Reported as an error. */
export class NotConfirmedError extends Error {
  constructor(readonly details: Args) {
    super(
      'Nothing was changed. Ready to Bill (status 2) puts the amount into billing. ' +
        'Ask the person whether to go ahead; if they say yes, call again with the same arguments plus confirmReadyToBill true.'
    );
    this.name = 'NotConfirmedError';
  }
}

/** Status 3 (Billed) is Autotask's to set. */
export function assertMilestoneStatus(status: unknown): void {
  if (status !== undefined && status !== IN_PROGRESS && status !== READY_TO_BILL) {
    throw new Error('status must be 1 (In Progress) or 2 (Ready to Bill). 3 (Billed) is set by Autotask when it bills. Nothing was sent.');
  }
}

function assertRecordId(name: string, value: unknown): void {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(`${name} must be a positive integer. Nothing was sent.`);
  }
}

/**
 * A date-time as a UTC instant, reading a missing offset as UTC (Autotask leaves it off) and a
 * bare date as midnight. Undefined for anything else, including any other offset.
 */
function instant(value: unknown): number | undefined {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:Z|\+00:?00)?)?$/.exec(String(value));
  if (!m) return undefined;
  const ms = Date.parse(`${m[1]}T${m[2] ?? '00:00'}Z`);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Whether the milestone already holds the value. False when in doubt, so the field is sent. */
function sameValue(field: string, held: unknown, wanted: unknown): boolean {
  if (held === wanted) return true;
  if (held === null || held === undefined || wanted === null || wanted === undefined) {
    return (held ?? null) === (wanted ?? null);
  }
  if (field === 'dateDue') {
    const a = instant(held);
    return a !== undefined && a === instant(wanted);
  }
  return typeof held === 'number' && typeof wanted === 'string' && wanted.trim() !== '' && Number(wanted) === held;
}

export async function createMilestoneGuarded(
  milestone: Args,
  confirmed: boolean,
  s: ContractMilestoneService,
): Promise<{ result: any; message: string }> {
  if (milestone.status === READY_TO_BILL && !confirmed) {
    throw new NotConfirmedError({ written: false, needsConfirmation: true, wouldCreate: milestone });
  }
  const id = await s.createContractMilestone(milestone);
  return { result: id, message: `Successfully created contract milestone with ID: ${id}` };
}

export async function updateMilestoneGuarded(
  id: number,
  contractID: number,
  wanted: Args,
  confirmed: boolean,
  s: ContractMilestoneService,
): Promise<{ result: any; message: string }> {
  assertRecordId('id', id);
  assertRecordId('contractID', contractID);

  let held: Args | null;
  try {
    held = await s.getContractMilestone(id);
  } catch (error) {
    if (error instanceof AutotaskRateLimitError) throw error;
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read contract milestone ${id}, so nothing was changed: ${why}`, { cause: error });
  }
  if (!held) throw new Error(`No contract milestone found with ID ${id}. Nothing was changed.`);
  if (held.contractID !== contractID) throw new Error(`Contract milestone ${id} is not on contract ${contractID}. Nothing was changed.`);
  if (held.status === BILLED) throw new Error(`Contract milestone ${id} is already Billed and cannot be changed. Nothing was changed.`);

  const changes: Args = {};
  for (const [field, value] of Object.entries(wanted)) {
    if (!sameValue(field, held[field], value)) changes[field] = value;
  }
  const fields = Object.keys(changes);
  if (fields.length === 0) {
    return {
      result: { id, contractID, written: false },
      message: `Nothing needs changing: contract milestone ${id} already holds those values. No change was sent.`,
    };
  }

  const toReady = changes.status === READY_TO_BILL;
  const newAmountWhenReady = 'amount' in changes && held.status === READY_TO_BILL;
  if ((toReady || newAmountWhenReady) && !confirmed) {
    throw new NotConfirmedError({
      written: false, needsConfirmation: true, id, contractID,
      changes: Object.fromEntries(fields.map((f) => [f, { old: held![f] ?? null, new: changes[f] }])),
    });
  }

  await s.updateContractMilestone(contractID, id, changes);

  let after: Args | null = null;
  try {
    after = await s.getContractMilestone(id);
  } catch { /* reported below */ }
  const report = fields.map((field) => ({
    field, old: held![field] ?? null, requested: changes[field], ...(after && { now: after[field] ?? null }),
  }));
  if (!after) {
    return {
      result: { id, contractID, written: true, verified: null, changes: report },
      message: `Autotask accepted the change to contract milestone ${id}, but it could not be read back. Do not send it again. Read the milestone to check what was saved.`,
    };
  }
  const differ = fields.filter((field) => !sameValue(field, after![field], changes[field]));
  return {
    result: { id, contractID, written: true, verified: differ.length === 0, changes: report },
    message: differ.length === 0
      ? `Successfully updated contract milestone ID: ${id}`
      : `Autotask accepted the change to contract milestone ${id}, but it does not hold what was requested: ${differ.join(', ')}. Do not send it again; check the values.`,
  };
}
