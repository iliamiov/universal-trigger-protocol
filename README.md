# Universal Trigger Protocol

**Start a real-world task in your own AI app.** Scan a QR code, tap an NFC tag or click a link. Your AI app shows what will happen, you approve, and the result comes back to you and to the screen you used.

It could be checking in to a hotel, charging a car, rebooking a flight, filling in a form or ordering shoes from an ad.

> **Status: concept, draft 0.1.** No AI app or business supports this, and nobody outside the project has reviewed it. The demos run on one computer with a made-up hotel and shop. The name may change. This is an independent project, not part of UCP or any other protocol.

## How it works

1. A **trigger**, such as a QR code, NFC tag or button, holds a normal web link.
2. Your AI app opens it and gets a **signed description** of the task.
3. You see an **approval sheet**: who is asking, what they'll do, what you'd share and what it costs.
4. You approve, and the app sends only those details.
5. The business sends back a **signed result** and updates its own screen.

Shopping uses the shop's [UCP](https://ucp.dev) checkout. It is designed so that one approval places the order and pays for it. **That has only been tested with a mock shop and mock payment.** With live Shopify stores, only looking up products has been tried. Real shops decide which apps may place orders, and otherwise you pay on the shop's page. See [what works today](spec/shopping-with-ucp.md#what-works-with-real-shops-today).

## Try it

```bash
npm install
npm run demo
```

Then follow [the steps in INTEGRATION.md](INTEGRATION.md#run-the-demos).

## What's here

| Path | What it is |
| :--- | :--- |
| [spec/core.md](spec/core.md) | The whole draft: triggers, task, approval sheet, result |
| [spec/shopping-with-ucp.md](spec/shopping-with-ucp.md) | How shopping uses UCP |
| [USE-CASES.md](USE-CASES.md) | Six tasks, and where this doesn't help |
| [examples/](examples) | A signed-task example for each use, checked against the schemas |
| [packages/core](packages/core) | Schemas, signing, checking and safe fetching |
| [packages/cli](packages/cli) | A command-line stand-in for an AI app |
| [packages/demo](packages/demo) | The hotel check-in screen and mock shop |
| [packages/shim](packages/shim) | A small "Open in your AI app" sheet for web pages |

## How it could be adopted

It is an open-source layer that any AI app can build in. No single company has to own it.

1. **AI apps first.** An app adds a scanner, an NFC reader and the approval sheet. People scan or tap inside the app, or send it a link from the share sheet. This needs nothing new from Apple or Google.
2. **Phones later, maybe.** If Apple or Google supported it natively, a normal scan or tap could open straight in the AI app you chose. Today the phone opens the browser, where the same link shows a normal web page.

Businesses can start at step 1, and their codes and tags wouldn't need to change for step 2. [Known limits](spec/core.md#known-limits) covers what the draft doesn't solve. The biggest one is that UTP [doesn't prove who you are](spec/core.md#proving-who-someone-is).

## Security

See [SECURITY.md](SECURITY.md) for how to report a problem.

## License

Code is [Apache-2.0](LICENSE), and `universaltrigger-shim.js` is MIT or Apache-2.0. The specs and schemas are [CC-BY-4.0](LICENSE-SPEC).
