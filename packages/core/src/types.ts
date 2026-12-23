export class TriggerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "TriggerError";
    this.code = code;
  }
}

/** The link opened a normal web page, not a task. `url` is where it ended up. */
export class NotATaskError extends TriggerError {
  readonly url: string;

  constructor(url: string) {
    super("ERR_NOT_A_TASK", "This link is a normal web page, not a task");
    this.url = url;
  }
}

export interface Money {
  amount: number;
  currency: string;
}

export interface TriggerJwk {
  kty: string;
  crv: string;
  alg?: string;
  use?: string;
  kid: string;
  x: string;
  y?: string;
  status?: "active" | "revoked";
}

// The types below mirror packages/core/schemas, which are the source of truth.

export interface Ask {
  field: string;
  label: string;
  reason: string;
  required: boolean;
  options?: string[];
}

export type Cost =
  | { kind: "free" }
  | { kind: "exact" | "up_to"; amount: number; currency: string; paid_with: string };

/** `id` names one exact variant. `product_id` names a product whose variant is still to be chosen. */
export type UcpItem = { id: string; quantity: number } | { product_id: string; quantity: number };

export type Action =
  | { type: "submit"; url: string }
  | { type: "ucp"; items: UcpItem[] }
  | { type: "web" };

export interface Task {
  universaltrigger: "0.1";
  id: string;
  issuer: string;
  issuer_name: string;
  issued_at: number;
  expires_at: number;
  type: string;
  title: string;
  summary?: string;
  place?: string;
  notice?: string;
  screen?: { session: string; match_code: string };
  asks: Ask[];
  cost?: Cost;
  action: Action;
  result_to: ("person" | "screen")[];
  web_url: string;
}

export interface Result {
  universaltrigger: "0.1";
  issuer: string;
  task_id: string;
  status: "done" | "failed" | "cancelled";
  message: string;
  reference?: string;
  details?: { label: string; value: string }[];
  finished_at: number;
}

export interface Submission {
  task: string;
  decision: "approve" | "cancel";
  values: Record<string, string>;
}

export interface IssuerMetadata {
  universaltrigger: "0.1";
  issuer: string;
  keys: TriggerJwk[];
}
