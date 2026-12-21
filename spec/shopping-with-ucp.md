# Shopping with UCP

**Draft 0.1. This is a concept.** It was written against UCP release 2026-08-25. It has only been tested with a mock shop and a mock payment provider, and **no real money has moved**. The messages match UCP's published schemas.

UCP already covers carts, prices, checkout and orders. The Universal Trigger Protocol (UTP) doesn't repeat any of that. It adds the approval sheet in the person's own AI app. **One approval there places the order and pays for it.** The shop's page is only a fallback.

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

1. The app reads `/.well-known/ucp` on the shop's domain and finds its REST service.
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

## Choosing a variant

This uses UCP's Get Product call (`POST /catalog/product`), part of `dev.ucp.shopping.catalog.lookup`.

1. The app asks for the product and gets its options, such as Size and Color.
2. It fills in what it already knows about the person and asks them for the rest. An AI model may help here, because the person still approves the exact variant on the sheet.
3. It sends the choices so far as `selected`. The shop answers with what is in stock for that selection.
4. It repeats this until every option is chosen and one variant in stock matches.

Rules for the app:

- **It must not treat the returned variants as the full list.** UCP returns only those that match the current selection.
- **It must compare `selected` in the answer with what it sent.** If a combination doesn't exist, the shop drops part of the selection. The app must then ask again, never accept the shop's substitute.
- It must not offer a value the shop says is out of stock for the current selection.
- The approval sheet must show the chosen options, even if the checkout's own item title leaves them out.

The shop sees the chosen options before the person approves. The app must not send anything else about them at this stage.

## Paying

UCP calls each way to pay a payment handler. The shop lists the ones it accepts in the checkout's `ucp.payment_handlers`. The app uses one it also supports.

- **The app never carries a card number.** The provider gives the app a token, and the app passes it to the shop in `payment.instruments`. The app must refuse to send a card number, even if a handler returns one.
- **The token should work once,** for this shop, checkout and amount, wherever the provider allows it. If it isn't limited to the amount, the shop could charge more than was approved, and the app could only report it afterwards.
- **The app must get provider addresses from the provider,** never from the shop's settings.
- **The token is requested after the final price check,** so it's never made for a price the person hasn't seen or for more than they approved.

### What is real and what is mocked

| Part | In the demo | In a real app |
| :--- | :--- | :--- |
| Payment provider | "Mock Pay" on your own computer. Anyone can ask it for a token | A provider with a UCP handler, such as Google Pay or Shop Pay, and an agreement with it |
| Card | Made up. No money moves | Held by the provider or wallet, never by the app |
| Approval | Typing "y" in a terminal | Face ID or similar |
| Shop | Made up | A shop whose UCP checkout accepts that handler |

**A wallet may show its own confirmation too.** One approval is only possible if the provider lets the app's sheet be the confirmation, or if the wallet's sheet replaces it. That has to be agreed with each provider.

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
- **The bank wants a check** (`requires_escalation`): the app opens `continue_url`, then carries on when the shop is ready.
- **The payment is declined:** the app opens `continue_url`, so the person can pay another way.
- **The answer is lost:** the order may or may not exist. The app must read the checkout first. If that doesn't settle it, it may repeat the same request once with the same `Idempotency-Key`. If it's still unclear, it must say so and never suggest that nothing was bought.

## Falling back to the shop's page

**The app opens the checkout's `continue_url`** when it can't pay for the order itself:

- The app and shop share no payment method.
- The app doesn't have the person's name, address or email.
- The shop needs something UCP can't collect, or offers pickup or split deliveries.

The sheet then says "You pay on" that domain, and the app doesn't send the person's details.

**The app opens the task's `web_url`** if the shop has no checkout it can use, has no catalog for a `product_id`, or has nothing in stock.

## The result

**There is no signed result for shopping.** UCP's checkout status and order already provide it, and the shop sends its own receipt.

## ZIP codes

Tax and delivery prices often need a ZIP code. The app asks once whether shops may see it, then remembers the answer. Without permission, the sheet shows the price the shop gives without it.

## Not covered

- **Choosing between delivery options,** such as express. The app takes the cheapest.
- **Saved cards, discount codes and paying in parts.**
- **Browsing or searching a catalog.** The task names the product. For anything wider, use a `web` action.
- **Choices outside the shop's options,** such as engraving. Those stay on the shop's page.
- **Accounts, returns and order tracking.** UCP handles orders after purchase.
- **ACP.** UCP came first because an app can find a shop's checkout from its domain.
