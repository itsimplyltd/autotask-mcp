/**
 * Iframe bridge + renderer for the Autotask confirmation card (MCP Apps,
 * SEP-1865). One static card for every `kind` (ticket, timeEntry, company,
 * contact, configurationItem); the draft arrives as the result of the matching
 * autotask_preview_* tool (data._card).
 *
 * Confirm calls autotask_create_ticket / autotask_create_time_entry through
 * app.callServerTool, sending ONLY that tool's own arguments (see
 * src/handlers/confirm-payload.ts, where that rule lives and is tested).
 * Option lists (status, priority, work type) come from the preview; the card
 * never makes up an id.
 *
 * Rendering uses DOM construction, no innerHTML: names, titles and notes can
 * carry untrusted PSA text, which only ever lands in text nodes.
 */
import { App } from "@modelcontextprotocol/ext-apps";
import {
  CREATE_TOOL_FOR_KIND,
  READ_ONLY_KINDS,
  describeRecordCreated,
  isRecordKind,
  blockingProblems,
  buildConfirmPayload,
  endTimeAfter,
  hoursBetween,
  localTimeOf,
  otherFieldRows,
  parseCreateOutcome,
  timeRangeToUtc,
  type ConfirmKind,
  type CreateOutcome,
  type TicketEdits,
  type TimeEntryEdits,
} from "../src/handlers/confirm-payload";

interface Brand {
  name?: string;
  logoUrl?: string;
  primaryColor?: string;
  accentColor?: string;
  bg?: string;
  text?: string;
}
declare global {
  interface Window {
    __BRAND__?: Brand;
  }
}

interface ConfirmOption {
  id: number | string | null;
  name: string;
}

/** Mirror of ConfirmCard in src/handlers/confirm.builder.ts - keep in sync. */
interface ConfirmCard {
  kind: ConfirmKind;
  createTool: string;
  heading: string;
  args: Record<string, unknown>;
  rows: Array<{ label: string; value: string; keys: string[] }>;
  warnings: string[];
  errors: string[];
  options: { status?: ConfirmOption[]; priority?: ConfirmOption[]; workType?: ConfirmOption[] };
  workTypeKey?: "billingCodeID" | "category";
  /** Create-argument keys Autotask requires: no "Autotask default" (omit the key) option for these. */
  required?: string[];
  /** Missing/invalid fields from Autotask's field information, by label and name. Confirm stays disabled while any remain. */
  fieldProblems?: string[];
}

const brand: Brand = window.__BRAND__ ?? {};
const app = new App({ name: "Autotask Confirmation Card", version: "1.0.0" });

type Phase = "editing" | "sending" | "done" | "uncertain" | "cancelled";

/** The user's time zone: the host's if it says, else the browser's. */
function userTimeZone(): string {
  return app.getHostContext()?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function applyBrand(): void {
  const root = document.documentElement.style;
  if (brand.primaryColor) root.setProperty("--brand-primary", brand.primaryColor);
  if (brand.accentColor) root.setProperty("--brand-accent", brand.accentColor);
  if (brand.bg) root.setProperty("--brand-bg", brand.bg);
  if (brand.text) root.setProperty("--brand-text", brand.text);
}

function el(tag: string, className = "", ...children: Array<Node | string | null>): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) if (child != null) node.append(child);
  return node;
}

function str(v: unknown): string {
  return v === undefined || v === null ? "" : String(v);
}

function labelled(label: string, control: HTMLElement): HTMLElement {
  const wrap = el("label", "edit");
  wrap.append(el("span", "label", label), control);
  return wrap;
}

function input(type: string, value: string, extra: Partial<HTMLInputElement> = {}): HTMLInputElement {
  const i = document.createElement("input");
  i.type = type;
  i.value = value;
  Object.assign(i, extra);
  return i;
}

function textarea(value: string): HTMLTextAreaElement {
  const t = document.createElement("textarea");
  t.value = value;
  return t;
}

/** The options for one field, without the "Autotask default" (null) entry when the field is required. */
function offered(card: ConfirmCard, key: string, options: ConfirmOption[] | undefined): ConfirmOption[] {
  const all = options ?? [];
  return card.required?.includes(key) ? all.filter((o) => o.id !== null) : all;
}

/** A dropdown over server-supplied options; the option value is its index. */
function select(
  options: ConfirmOption[],
  selectedId: unknown,
  placeholder?: string,
): HTMLSelectElement {
  const s = document.createElement("select");
  if (placeholder) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = placeholder;
    s.append(o);
  }
  // A value the draft carries that the options lack stays selectable, so
  // opening the card never silently changes it.
  if (selectedId !== undefined && selectedId !== null && !options.some((o) => String(o.id) === String(selectedId))) {
    options.push({ id: selectedId as number | string, name: `#${selectedId}` });
  }
  options.forEach((opt, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = opt.name;
    s.append(o);
  });
  const at = options.findIndex((o) => (selectedId === undefined ? o.id === null : String(o.id) === String(selectedId)));
  s.value = at >= 0 ? String(at) : placeholder ? "" : "0";
  return s;
}

function chosen(select: HTMLSelectElement, options: ConfirmOption[]): ConfirmOption | undefined {
  return select.value === "" ? undefined : options[Number(select.value)];
}

function render(card: ConfirmCard): void {
  // The tool to call comes from the kind, never from the data, so a draft can
  // never name a different tool.
  const createTool = CREATE_TOOL_FOR_KIND[card.kind];
  if (!createTool) {
    document
      .getElementById("root")!
      .replaceChildren(el("div", "msg msg--error", `Cannot confirm: unknown draft kind "${String(card.kind)}".`));
    return;
  }
  let phase: Phase = "editing";

  const brandRow = el("div", "brandrow");
  if (brand.logoUrl) {
    const logo = document.createElement("img");
    logo.src = brand.logoUrl;
    logo.alt = brand.name || "logo";
    brandRow.append(logo);
  }
  if (brand.name) brandRow.append(el("span", "brand", brand.name));

  const messages = el("div", "msgs");
  const status = el("div", "msgs");

  // Read-only lookups.
  const rows = el("div", "rows");
  for (const r of card.rows) {
    rows.append(el("div", "", el("span", "label", r.label), el("div", "value", r.value)));
  }
  // Every field Confirm will send is shown: inputs, rows, or - for anything
  // else - read-only under "Other fields".
  const others = otherFieldRows(
    card.kind,
    buildConfirmPayload(card.kind, card.args),
    card.rows.flatMap((r) => r.keys ?? []),
  );
  const otherSection =
    others.length > 0
      ? el(
          "div",
          "",
          el("span", "label", "Other fields (sent as shown)"),
          el("div", "rows", ...others.map((o) => el("div", "", el("span", "label", o.label), el("div", "value", o.value)))),
        )
      : null;
  const hint = el(
    "p",
    "hint",
    READ_ONLY_KINDS.includes(card.kind)
      ? "To change anything here, say so in the chat and a new preview will be made."
      : card.rows.length > 0
        ? "To change any of the names above, say so in the chat and a new preview will be made."
        : null,
  );

  // Editable fields, per kind.
  const controls: HTMLElement[] = [];
  let readEdits: () => TicketEdits | TimeEntryEdits;

  if (card.kind === "ticket") {
    const a = card.args;
    const title = input("text", str(a.title));
    const description = textarea(str(a.description));
    const prio = offered(card, "priority", card.options.priority);
    const stat = offered(card, "status", card.options.status);
    const priority = select(prio, a.priority);
    const statusSel = select(stat, a.status);
    const due = input("text", str(a.dueDateTime), { placeholder: "2026-03-15T17:00:00Z" });
    controls.push(
      labelled("Title", title),
      labelled("Description", description),
      el("div", "edit__row", labelled("Priority", priority), labelled("Status", statusSel)),
      labelled("Due (ISO 8601, e.g. 2026-03-15T17:00:00Z)", due),
    );
    readEdits = (): TicketEdits => ({
      title: title.value,
      description: description.value,
      priority: chosen(priority, prio)?.id as number | null | undefined,
      status: chosen(statusSel, stat)?.id as number | null | undefined,
      dueDateTime: due.value,
    });
  } else if (card.kind === "timeEntry") {
    const a = card.args;
    const date = input("date", str(a.dateWorked).slice(0, 10));
    const hours = input("number", str(a.hoursWorked), { step: "0.25", min: "0" });
    const zone = userTimeZone();
    const start = input("time", localTimeOf(a.startDateTime, zone));
    const end = input("time", localTimeOf(a.endDateTime, zone));
    // Start, end and hours always agree: a new start or new hours moves the
    // end, and a new end changes the hours.
    const moveEnd = (): void => {
      const h = Number.parseFloat(hours.value);
      if (h > 0) end.value = endTimeAfter(date.value, start.value, h, zone);
    };
    start.addEventListener("input", () => {
      if (start.value) moveEnd();
      else end.value = "";
    });
    hours.addEventListener("input", () => {
      if (start.value) moveEnd();
    });
    end.addEventListener("input", () => {
      const range = timeRangeToUtc(date.value, start.value, end.value, zone);
      const h = hoursBetween(range.startDateTime, range.endDateTime);
      if (h !== undefined) hours.value = String(h);
    });
    const summary = textarea(str(a.summaryNotes));
    const internal = textarea(str(a.internalNotes));
    const wt = offered(card, card.workTypeKey ?? "billingCodeID", card.options.workType);
    const isCategory = card.workTypeKey === "category";
    const workType = select(wt, a[card.workTypeKey ?? "billingCodeID"], isCategory ? "Choose a category" : undefined);
    controls.push(
      el("div", "edit__row", labelled("Date worked", date), labelled("Hours", hours)),
      el("div", "edit__row", labelled(`Start (optional, ${zone})`, start), labelled(`End (optional, ${zone})`, end)),
      labelled(isCategory ? "Category (work type)" : "Work type", workType),
      labelled("Summary notes", summary),
      labelled("Internal notes", internal),
    );
    readEdits = (): TimeEntryEdits => {
      const edits: TimeEntryEdits = {
        dateWorked: date.value,
        summaryNotes: summary.value,
        internalNotes: internal.value,
        ...timeRangeToUtc(date.value, start.value, end.value, zone),
      };
      const h = Number.parseFloat(hours.value);
      if (!Number.isNaN(h)) edits.hoursWorked = h;
      const pick = chosen(workType, wt);
      if (isCategory) {
        if (pick) edits.category = String(pick.id);
      } else if (pick) {
        edits.billingCodeID = pick.id as number | null;
      }
      return edits;
    };
  } else {
    // Company, contact, configuration item: read-only. Change a value in the chat and preview again.
    readEdits = (): TicketEdits => ({});
  }

  const confirm = el("button", "btn", "Confirm") as HTMLButtonElement;
  const cancel = el("button", "btn btn--secondary", "Cancel") as HTMLButtonElement;
  const allInputs = (): Array<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement> =>
    Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(".edit input, .edit select, .edit textarea"));

  function currentPayload(): Record<string, unknown> {
    return buildConfirmPayload(card.kind, card.args, readEdits());
  }

  // Problems Autotask would reject; recomputed on every edit so entering a
  // due date, for example, frees Confirm.
  function refresh(): void {
    if (phase !== "editing") return;
    const fieldProblems = card.fieldProblems ?? [];
    const problems = blockingProblems(card.kind, currentPayload());
    messages.replaceChildren(
      ...(fieldProblems.length > 0
        ? [
            el("div", "msg msg--error", "Confirm will fail until these are fixed. Ask in the chat, then preview again:"),
            ...fieldProblems.map((p) => el("div", "msg msg--error", p)),
          ]
        : []),
      ...card.warnings.map((w) => el("div", "msg msg--warn", w)),
      ...problems.map((p) => el("div", "msg msg--error", p)),
    );
    confirm.disabled = problems.length > 0 || fieldProblems.length > 0;
  }

  function lock(): void {
    for (const i of allInputs()) i.disabled = true;
    cancel.disabled = true;
  }

  confirm.addEventListener("click", async () => {
    // One call at a time, and never again after a success.
    if (phase !== "editing") return;
    const payload = currentPayload();
    if (blockingProblems(card.kind, payload).length > 0) return;
    phase = "sending";
    confirm.disabled = true;
    cancel.disabled = true;
    confirm.textContent = "Creating…";
    status.replaceChildren();
    let outcome: CreateOutcome;
    try {
      const result = await app.callServerTool({ name: createTool, arguments: payload });
      outcome = parseCreateOutcome(result as Parameters<typeof parseCreateOutcome>[0]);
    } catch (error) {
      // No reply (a timeout, say): the record may still have been created.
      outcome = { ok: false, uncertain: true, error: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.ok) {
      phase = "done";
      lock();
      confirm.textContent = "Created";
      messages.replaceChildren();
      root.classList.add("card--done");
      status.replaceChildren(el("div", "msg msg--ok", await describeResult(card.kind, outcome.id as number, payload)));
    } else if (outcome.uncertain) {
      phase = "uncertain";
      lock();
      confirm.textContent = "Check Autotask";
      status.replaceChildren(
        el(
          "div",
          "msg msg--warn",
          `This may already have been created. Check Autotask before trying again; to retry, ask for a new preview. Reply: ${outcome.error}`,
        ),
      );
    } else {
      phase = "editing";
      confirm.textContent = "Confirm";
      cancel.disabled = false;
      status.replaceChildren(el("div", "msg msg--error", `Not created: ${outcome.error}`));
      refresh();
    }
  });

  cancel.addEventListener("click", () => {
    if (phase !== "editing") return;
    phase = "cancelled";
    lock();
    confirm.disabled = true;
    messages.replaceChildren();
    root.classList.add("card--cancelled");
    status.replaceChildren(el("div", "msg msg--muted", "Cancelled. Nothing was created."));
  });

  const body = el(
    "div",
    "card__body",
    brandRow,
    el("h1", "", card.heading),
    messages,
    rows,
    otherSection,
    hint,
    ...controls,
    status,
    el("div", "actions", confirm, cancel),
  );
  const root = el("div", "card", el("div", "card__bar"), body);
  document.getElementById("root")!.replaceChildren(root);

  for (const i of allInputs()) {
    i.addEventListener("input", refresh);
    i.addEventListener("change", refresh);
  }
  refresh();
}

/** The success line: ticket number and id, or time entry id and hours. */
async function describeResult(kind: ConfirmKind, id: number, payload: Record<string, unknown>): Promise<string> {
  if (kind === "timeEntry") {
    return `Time entry created: ID ${id}, ${payload.hoursWorked} hours.`;
  }
  if (kind === "company") return `Company created: ${str(payload.companyName)} (ID ${id}).`;
  if (kind === "contact") return `Contact created: ${str(payload.firstName)} ${str(payload.lastName)} (ID ${id}).`;
  if (kind === "configurationItem") return `Configuration item created: ${str(payload.referenceTitle)} (ID ${id}).`;
  if (isRecordKind(kind)) return describeRecordCreated(kind, id, payload);
  // The create tool returns only the new id; read the ticket back for its number.
  try {
    // The ticket number comes from the ticket card in the result's _meta
    // (itsl/card); the details result no longer carries structuredContent.
    const result = (await app.callServerTool({ name: "autotask_get_ticket_details", arguments: { ticketID: id } })) as {
      _meta?: Record<string, unknown>;
    };
    const number = (result._meta?.["itsl/card"] as { ticketNumber?: string } | undefined)?.ticketNumber;
    if (number) return `Ticket created: ${number} (ID ${id}).`;
  } catch {
    /* the ticket exists; the number is a nicety */
  }
  return `Ticket created: ID ${id}.`;
}

// The card arrives in the tool result's _meta["itsl/card"]. It is NOT in
// structuredContent (hosts show the model that instead of content, bypassing the
// untrusted-content wrapper) and there is no content fallback: content[0] is the
// wrapped plain-text preview summary, not JSON. If a host drops _meta, no card
// renders; the model-facing text is still complete.
function extractCard(result: { _meta?: Record<string, unknown> }): ConfirmCard | null {
  const card = result._meta?.["itsl/card"] as ConfirmCard | undefined;
  if (card && Object.prototype.hasOwnProperty.call(CREATE_TOOL_FOR_KIND, card.kind) && card.args) return card;
  return null;
}

applyBrand();

// Must be set before connect() so the initial tool-result isn't missed.
app.ontoolresult = (result) => {
  const card = extractCard(result as Parameters<typeof extractCard>[0]);
  if (card) render(card);
};

app.connect();
