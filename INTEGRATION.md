# Build with it

**This is a concept.** Use it for prototypes, not for real customers or payments. It needs Node 22.18 or later and has no dependencies.

## Run the demos

```bash
npm install
npm run demo
```

This starts a hotel check-in screen at `http://127.0.0.1:3400/` and a shop ad at `http://127.0.0.1:3401/`. Open one in a browser. In a second terminal, pass the link under its QR code to the stand-in AI app:

```bash
npm run app -- <link> --allow-localhost --details examples/my-details.json
```

For the shop, add `--ucp-profile https://agent.example/profile --mock-pay http://127.0.0.1:3402`. Mock Pay moves no money. Leave out `--mock-pay` to see the fallback, where you pay on the shop's page.

The mock shop speaks UCP over REST. To use MCP instead, as Shopify stores do, start it with `SHOP_TRANSPORT=mcp npm run demo`.

The servers accept connections from your own computer only, so a phone can read the QR code but can't open the link. The stand-in app takes the link itself, whichever trigger it came from.

## Add it to a business

1. **Publish your keys** at `/.well-known/universaltrigger.json`.
2. **Serve a signed task** from one `https` link when the request accepts `application/universaltrigger-task+jwt`. Serve your normal page otherwise.
3. **Accept the submission,** do the task and return a signed result.
4. **Check who it is** before you charge a saved card, change a booking or reveal anything personal. [A reference number isn't enough](spec/core.md#proving-who-someone-is).
5. **Put that link on your triggers:** a QR code, an NFC tag, a button, or all three.

```ts
import { signTask, verifyTask, signResult } from "@universaltrigger/core";

const jws = signTask(task, privateKey, "2026-12"); // Throws if the task breaks a rule.
```

[`packages/demo/src/hotel.ts`](packages/demo/src/hotel.ts) is a complete example, including the live screen.

## Add it to an AI app

[`packages/cli/src/client.ts`](packages/cli/src/client.ts) runs everything after the trigger. Your app reads the QR code or NFC tag and passes in the link. You also supply the approval sheet, the person's saved details and a way to open a page:

```ts
import { runTask } from "@universaltrigger/cli";

const outcome = await runTask(link, {
  details,          // { full_name: "Alex Rivera", ... }
  knownIssuers,     // businesses this person has used before
  approve,          // shows the sheet, on the person's own device, and returns { approved, optional }
  fill,             // asks for anything missing, showing which domain is asking
  openUrl,          // opens a page the person has approved, or a bank check
  address,          // where orders are delivered, sent only after approval
  chooseVariant,    // asks for a size, color or other option. The shop sees the answer at once
  mayShareZip,      // asks whether this one shop may see the ZIP code
}, {
  ucpAgentProfile,  // the public address of your app's UCP profile. Shops fetch it
  paymentHandlers,  // the ways your app can pay, such as Google Pay
});
```

Build the sheet from the `Sheet` object it gives you. Don't let the AI model write any of it, or press Confirm.

An ordinary web link also reaches `approve`, with `opensPage` set and `domainConfirmed` false. Show where it goes, not a confirmed business.

Keep shopping preferences, such as a size, apart from personal details. Pass only the preferences to `matchOptions`, because the shop chooses the names it matches.

**Shops are reached over REST or MCP,** whichever they offer. Your app doesn't need to do anything different. See [what works with real shops today](spec/shopping-with-ucp.md#what-works-with-real-shops-today).

**To take real payments,** write a `PaymentHandler` for a provider that has a UCP handler. [`packages/cli/src/payment.ts`](packages/cli/src/payment.ts) has the interface and the mock one. List the same handlers in your UCP profile.

A real app also needs to check the IP address each domain resolves to, and to unlock approval with something like Face ID.

## Add a button to a web page

[`packages/shim/universaltrigger-shim.js`](packages/shim/universaltrigger-shim.js) turns `<a rel="universaltrigger" href="...">` into a small sheet with share, copy and "Continue on this website".

## Test

```bash
npm test
```
