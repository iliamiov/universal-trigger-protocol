# Shopping with UCP

**Draft 0.1. This is a concept.** It was written against UCP release 2026-08-25. Ordering has only been tested with a mock shop and a mock payment provider, and **no real money has moved**. Looking up products has also worked with two live Shopify stores. The messages match UCP's published schemas.

UCP already covers carts, prices, checkout and orders. The Universal Trigger Protocol (UTP) doesn't repeat any of that. It adds the approval sheet in the person's own AI app. **It is designed so that one approval there places the order and pays for it.** Otherwise the person finishes on the shop's page.

## What works with real shops today

**In-app payment has only worked with the mock shop.** The Shopify stores we looked at in December 2026 offer UCP only over MCP, which this client supports. This is how far it gets with them:

| Step | Without a token | How we know |
| :--- | :--- | :--- |
| Read `/.well-known/ucp`, connect and list the tools | Works | Tried on live stores |
| Look up a product and narrow it to one variant | Works | Tried on two live stores, with this client |
| Create, read, update or cancel a checkout | Allowed, with low rate limits | [Shopify's documentation](https://shopify.dev/docs/agents/profiles/auth-and-rate-limiting). **We haven't created a checkout on a live store** |
| Place the order | Refused. It needs a token with permission to complete purchases | Shopify's documentation |

So without that token, the most to expect is the approval sheet with the shop's price, and then the shop's page to pay on. According to a reply in [Shopify's developer forum](https://community.shopify.dev/t/how-can-a-token-tier-ucp-client-obtain-permission-to-call-complete-checkout/36590), the permission is granted case by case. **This client can't send a token yet.** Shopify also requires the buyer's IP address with every request that carries one.

To place an order in the app at a real shop, all of this has to be true:

- **The shop lets this app place orders,** as above.
- **They share a payment method,** and the payment provider has accepted the app.
- **The price is known before approval.** If the shop can only work out tax or delivery from the full address, the person is asked a second time.

## UCP's own link

UCP has a printable shopping link (`dev.ucp.shopping.permalink`). It opens the shop's page in a browser with the items already in the cart. **If that's all a shop needs, use it instead of this.**

Use this when the same trigger should open in the person's AI app, or when shopping is one of several tasks a business offers this way.

## The task

```json task
{
  "universaltrigger": "0.1",
  "id": "tsk_example_shop",
  "issuer": "https://solaris.example",
  "issuer_name": "Solaris Running",
  "issued_at": 1797890000,
  "expires_at": 1797890300,
  "type": "shop",
  "title": "Order Trail Runner Pro",
  "asks": [],
  "action": {
    "type": "ucp",
    "items": [
      {
        "product_id": "trail-runner-pro",
        "quantity": 1
      }
    ]
  },
  "result_to": [
    "person"
  ],
  "web_url": "https://solaris.example/shop"
}
```

The task has no price. The price on the sheet always comes from the shop's checkout.

Each item has a `quantity` and one of these:

- **`id`** names one exact variant. Use it when there is nothing to choose, such as a bag of coffee.
- **`product_id`** names a product with options, such as a shoe in several sizes. The person's app chooses the variant. **One QR code on a TV ad then works for everyone.**

A task never lists sizes, colors or any other product option. Those stay in the shop's own catalog, so the same task format works for any product.

## Steps

1. The app reads `/.well-known/ucp` on the shop's domain and finds how to reach its checkout: [REST or MCP](#rest-and-mcp).
2. For each `product_id`, it chooses a variant, as described below.
3. It creates a checkout with the exact variants (`POST /checkout-sessions`).
4. It checks that the checkout has those variants and the prices add up. If not, it stops.
5. It picks a payment method that both the app and the shop support.
6. It shows the approval sheet: items, chosen options, total, payment method, and the name, address and email the shop will get.
7. **The person approves.**
8. It sends the name, address and email (`PUT /checkout-sessions/{id}`). If the total went up or an item changed, it asks again.
9. It gets a one-time payment token for the final total from the payment provider.
10. It places the order (`POST /checkout-sessions/{id}/complete`) and shows the order number.

UCP asks for "a trusted and deterministic UI for the user to review the checkout details and place the order". **The approval sheet is that UI,** because code builds it from checked data and an AI model can't change it.

## REST and MCP

A shop can offer the same UCP calls over REST, MCP or both. The app uses REST if it's there, because it takes fewer requests, and MCP otherwise. **Every rule on this page applies to both.** The steps above show the REST calls. These are the MCP tools:

| REST | MCP tool |
| :--- | :--- |
| `POST /catalog/product` | `get_product` |
| `POST /checkout-sessions` | `create_checkout` |
| `GET /checkout-sessions/{id}` | `get_checkout` |
| `PUT /checkout-sessions/{id}` | `update_checkout` |
| `POST /checkout-sessions/{id}/complete` | `complete_checkout` |
| `POST /checkout-sessions/{id}/cancel` | `cancel_checkout` |

Over MCP:

- **The app's profile goes in `meta["ucp-agent"]`,** not in a header. The shop fetches that address, so it must be public. Shopify refuses the request if it can't.
- **The `Idempotency-Key` becomes `meta["idempotency-key"]`,** for placing an order and for cancelling.
- **The app connects with MCP's `initialize` handshake,** and sends back a session ID if it's given one. If the shop refuses the handshake, the app uses the newer form of MCP (2026-07-28), which has none.
- **The answer is in `structuredContent`.** It can arrive as JSON or as an event stream, and the app must accept both.
- **Only a clear refusal counts as "no" to an order:** a 4xx status other than `408`, `409`, `425` or `429`, or a JSON-RPC error that means the request never ran (`-32700`, `-32600`, `-32601` or `-32602`). For any other error, or an answer without a checkout, the order may exist. See [When something changes](#when-something-changes).

What live Shopify stores did that you might not expect:

- They gave no session ID, and answered with plain JSON.
- They support the handshake up to MCP 2025-11-25. Asked for a version they don't know, they offered 2024-11-05.
- Without a selection, `get_product` leaves out which options are in stock. For a sold-out selection it returns no variants.
- An unknown product or checkout comes back with status 200, `isError: true` and no product or checkout.
- Each answer carries everything twice, plus about 5 KB about the shop. One answer with four variants took 48 KB.

## Choosing a variant

This uses UCP's Get Product call, part of `dev.ucp.shopping.catalog.lookup`.

1. The app asks for the product and gets its options, such as Size and Color.
2. It may suggest a saved preference, such as a size, and asks the person for the rest. **The person confirms each choice before it is sent,** after seeing the shop's domain. An AI model may help with suggestions.
3. It sends the choices so far as `selected`. The shop answers with what is in stock for that selection.
4. It repeats this until every option is chosen and one variant in stock matches.

Rules for the app:

- **It must match option names against shopping preferences only, never the person's details.** The shop chooses the names. Without this rule, a shop could offer an "option" called `date_of_birth` with every date in it, and learn the answer.
- **It must not treat the returned variants as the full list.** UCP returns only those that match the current selection.
- **It must compare `selected` in the answer with what it sent.** If a combination doesn't exist, the shop drops part of the selection. The app must then ask again, never accept the shop's substitute.
- It must not offer a value the shop says is out of stock for the current selection.
- The approval sheet must show the chosen options, even if the checkout's own item title leaves them out.

The shop sees the chosen options before the person approves the order. The app must not send anything else about them at this stage.

## Paying

UCP calls each way to pay a payment handler. The shop lists the ones it accepts in the checkout's `ucp.payment_handlers`. The app uses one it also supports.

- **The app never carries a card number.** The provider gives the app a token, and the app passes it to the shop in `payment.instruments`. The app must refuse to send a card number, even if a handler returns one.
- **The token should work once,** for this shop, checkout and amount, wherever the provider allows it. If it isn't limited to the amount, the shop could charge more than was approved, and the app could only report it afterwards.
- **The app must get provider addresses from the provider,** never from the shop's settings.
- **The token is requested after the final price check,** so it's never made for a price the person hasn't seen or for more than they approved.

### What is real and what is mocked

| Part | In the demo | In a real app |
| :--- | :--- | :--- |
| Payment provider | "Mock Pay" on your own computer. Anyone can ask it for a token | A provider with a UCP handler, such as Google Pay, Shop Pay or [Stripe](https://docs.stripe.com/agentic-commerce/protocols/ucp/stripe-payments-handler) (in private preview), and an agreement with it |
| Card | Made up. No money moves | Held by the provider or wallet, never by the app |
| Approval | Typing "y" in a terminal | Face ID or similar |
| Shop | Made up | A shop whose UCP checkout accepts that handler |

**A wallet may show its own confirmation too.** One approval is only possible if the provider lets the app's sheet be the confirmation, or if the wallet's sheet replaces it. That has to be agreed with each provider. [Shop Pay](https://shopify.dev/docs/agents/carts-and-checkout/shop-pay-handler), for example, has the buyer confirm in its own wallet or link their account first. It also checks the delivery address, which this client's payment interface doesn't pass on yet.

**AP2 is not required, and isn't built here.** UCP recommends it for agents, because the person's device signs the exact terms, which protects them better than a token. It would fit at step 9.

## What the shop learns, and when

| Before approval | After approval |
| :--- | :--- |
| The items and chosen options | Name and delivery address |
| ZIP code, only if the person allows it | Email, for the order confirmation UCP requires shops to send |
| | The payment token |

The email can be a relay address. The app must not send a phone number unless it was on the approval sheet. If the person declines after a price change, the app cancels the checkout and says that the shop already has their details.

## When something changes

- **The total goes up,** once the address is known or while the order is being placed: the app asks again and gets a new token. A lower total needs no new approval.
- **The delivery option is left open:** the app picks the cheapest. If that adds a cost, it asks again.
- **The bank wants a check** (`requires_escalation`): the app asks to open `continue_url`, then carries on when the shop is ready.
- **The payment is declined:** the app asks to open `continue_url`, so the person can pay another way.
- **The answer is lost:** the order may or may not exist. The app must read the checkout first. If that doesn't settle it, it may repeat the same request once with the same `Idempotency-Key`. If it's still unclear, it must say so and never suggest that nothing was bought. "Busy" answers such as `409` count as unclear, not as a refusal. **Until it is settled, the app must not open a page where the person could pay again.**

## Falling back to the shop's page

**The shop can point `continue_url` at any domain, so the app must show the address and ask before opening it.** It uses that page when it can't pay for the order itself:

- The app and shop share no payment method.
- The app doesn't have the person's name, address or email.
- The shop needs something UCP can't collect, or offers pickup or split deliveries.

The sheet then says "You pay on" that domain, and the app doesn't send the person's details.

**The app opens the task's `web_url`** if the shop has no checkout it can use, has no catalog for a `product_id`, or has nothing in stock. It does the same if anything goes wrong before the approval sheet, such as a refused request or a checkout with different items. The person approves opening the page first.

## The result

**There is no signed result for shopping.** UCP's checkout status and order already provide it, and the shop sends its own receipt.

## ZIP codes

Tax and delivery prices often need a ZIP code. The app asks whether this shop may see it, showing the shop's domain, and may remember the answer for that domain only. Without permission, the sheet shows the price the shop gives without it.

## Not covered

- **Choosing between delivery options,** such as express. The app takes the cheapest.
- **Saved cards, discount codes and paying in parts.**
- **Browsing or searching a catalog.** The task names the product. For anything wider, use a `web` action.
- **Choices outside the shop's options,** such as engraving. Those stay on the shop's page.
- **Accounts, returns and order tracking.** UCP handles orders after purchase.
- **ACP.** UCP came first because an app can find a shop's checkout from its domain.
