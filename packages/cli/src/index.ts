#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { TriggerError } from "@universaltrigger/core";
import { matchOptions, runTask } from "./client.ts";
import type { Asker } from "./client.ts";
import { mockPayHandler } from "./payment.ts";
import { renderOutcome, renderSheet } from "./render.ts";

export * from "./client.ts";
export * from "./payment.ts";
export { renderOutcome, renderSheet } from "./render.ts";

const USAGE = `Usage: universaltrigger <link> [options]

Opens a task link, shows the approval sheet and prints the result.

  --details <file>       JSON file of your details, such as {"full_name": "..."}. See examples/my-details.json
  --state <file>         Remembers known businesses (default: ~/.universaltrigger/state.json)
  --ucp-profile <url>    This app's hosted UCP profile, needed for UCP shopping
  --mock-pay <url>       Pay in the app with the demo's Mock Pay (no real money)
  --allow-localhost      Allow http://127.0.0.1 for the demo
`;

interface State {
  known: string[];
  /** Whether each shop may see the ZIP code, by domain. */
  shareZip?: Record<string, boolean>;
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
  // Refuses piped-in answers. This is no real barrier: a script or an AI agent can open a fake terminal. A real app
  // needs approval the agent can't reach, such as Face ID on the person's own device.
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
  const { shipping_address: address, preferences = {}, ...details } = values.details ? JSON.parse(fs.readFileSync(values.details, "utf8")) : {};
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const yes = async (question: string) => /^y(es)?$/i.test((await rl.question(question)).trim());
  const declined = new Set<string>();
  let introduced = false;
  /** Says who is asking before the first question that comes ahead of the approval sheet. */
  const introduce = ({ name, domain, firstTime }: Asker) => {
    if (introduced) return;
    introduced = true;
    console.log(`${domain} is asking. It calls itself "${name}".${firstTime ? " You haven't used it before." : ""}`);
  };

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
        async fill(ask, asker) {
          introduce(asker);
          const options = ask.options ?? [];
          options.forEach((option, i) => console.log(`  ${i + 1}. ${option}`));
          const answer = (await rl.question(`${ask.label} (${ask.reason}): `)).trim();
          return options[Number(answer) - 1] ?? (answer || undefined);
        },
        async chooseVariant(product) {
          introduce(product.shop);
          if (product.problem) console.log(product.problem);
          for (const [name, label] of Object.entries(matchOptions(product, preferences))) {
            if (declined.has(name)) continue;
            // The shop sees this at once, so a saved preference is only ever a suggestion.
            if (await yes(`${product.title}: use your saved ${name}, ${label}? ${product.shop.domain} will see it. [y/N] `)) return { [name]: label };
            declined.add(name);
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
          introduce(shop);
          const answers = typeof state.shareZip === "object" ? state.shareZip : {};
          if (!Object.hasOwn(answers, shop.domain)) {
            answers[shop.domain] = await yes(`Let ${shop.domain} see your ZIP code now, to work out tax and delivery? [y/N] `);
            state.shareZip = answers;
            save();
          }
          return answers[shop.domain];
        },
      },
      {
        allowLocalhost: values["allow-localhost"],
        ucpAgentProfile: values["ucp-profile"],
        paymentHandlers: values["mock-pay"] ? [mockPayHandler(values["mock-pay"])] : [],
      },
    );
    console.log(renderOutcome(outcome));
    if (outcome.status === "done" && outcome.issuer && !state.known.includes(outcome.issuer)) {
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
