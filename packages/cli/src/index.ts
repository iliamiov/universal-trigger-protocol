#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { TriggerError } from "@universaltrigger/core";
import { matchOptions, runTask } from "./client.ts";
import { mockPayHandler } from "./payment.ts";
import { renderOutcome, renderSheet } from "./render.ts";

export * from "./client.ts";
export * from "./payment.ts";
export { renderOutcome, renderSheet } from "./render.ts";

const USAGE = `Usage: universaltrigger <link> [options]

Opens a task link, shows the approval sheet and prints the result.

  --details <file>       JSON file of your details, such as {"full_name": "..."}
  --state <file>         Remembers known businesses (default: ~/.universaltrigger/state.json)
  --ucp-profile <url>    This app's hosted UCP profile, needed for UCP shopping
  --mock-pay <url>       Pay in the app with the demo's Mock Pay (no real money)
  --allow-localhost      Allow http://127.0.0.1 for the demo
`;

interface State {
  known: string[];
  shareZip?: boolean;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      details: { type: "string" },
      state: { type: "string" },
      "ucp-profile": { type: "string" },
      "mock-pay": { type: "string" },
      "allow-localhost": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  // Approval must come from a person at a keyboard, not from a script or AI model piping in "y".
  if (!process.stdin.isTTY) {
    console.error("Stopped: approval needs a person at an interactive terminal. Piped input is refused.");
    return 1;
  }
  const statePath = values.state ?? path.join(os.homedir(), ".universaltrigger", "state.json");
  const state: State = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { known: [] };
  const save = () => {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
  };
  const { shipping_address: address, ...details } = values.details ? JSON.parse(fs.readFileSync(values.details, "utf8")) : {};
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const yes = async (question: string) => /^y(es)?$/i.test((await rl.question(question)).trim());

  try {
    const outcome = await runTask(
      positionals[0],
      {
        details,
        address,
        knownIssuers: new Set(state.known),
        async approve(sheet) {
          console.log(renderSheet(sheet, process.stdout.isTTY));
          const optional: string[] = [];
          for (const item of sheet.optional) {
            if (await yes(`Also share ${item.label}? [y/N] `)) optional.push(item.field);
          }
          const approved = await yes("Approve? [y/N] ");
          return { approved, optional };
        },
        async fill(ask) {
          const options = ask.options ?? [];
          options.forEach((option, i) => console.log(`  ${i + 1}. ${option}`));
          const answer = (await rl.question(`${ask.label} (${ask.reason}): `)).trim();
          return options[Number(answer) - 1] ?? (answer || undefined);
        },
        async chooseVariant(product) {
          if (product.problem) console.log(product.problem);
          const saved = matchOptions(product, details);
          if (Object.keys(saved).length > 0) {
            for (const [name, label] of Object.entries(saved)) console.log(`${product.title}: using your saved ${name}, ${label}`);
            return saved;
          }
          const option = product.options.find((item) => !Object.hasOwn(product.chosen, item.name));
          if (!option) return undefined;
          console.log(`${product.title}: choose ${option.name}`);
          option.values.forEach((value, i) => console.log(`  ${i + 1}. ${value.label}${value.available === false ? " (not available)" : ""}`));
          for (;;) {
            const answer = (await rl.question("Number, or Enter to stop: ")).trim();
            if (!answer) return undefined;
            const value = option.values[Number(answer) - 1];
            if (value && value.available !== false) return { [option.name]: value.label };
          }
        },
        openUrl: async (url) => console.log(`Open this page: ${url}`),
        async mayShareZip(shop) {
          if (state.shareZip === undefined) {
            state.shareZip = await yes(`Share your ZIP code with shops to see tax and delivery prices? ${shop} is asking. [y/N] `);
            save();
          }
          return state.shareZip;
        },
      },
      {
        allowLocalhost: values["allow-localhost"],
        ucpAgentProfile: values["ucp-profile"],
        paymentHandlers: values["mock-pay"] ? [mockPayHandler(values["mock-pay"])] : [],
      },
    );
    console.log(renderOutcome(outcome));
    if (outcome.status === "done" && !state.known.includes(outcome.issuer)) {
      state.known.push(outcome.issuer);
      save();
    }
    return outcome.status === "failed" || outcome.status === "unknown" ? 1 : 0;
  } catch (err) {
    if (!(err instanceof TriggerError)) throw err;
    console.error(`Stopped: ${err.message} (${err.code})`);
    return 1;
  } finally {
    rl.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = await main();
}
