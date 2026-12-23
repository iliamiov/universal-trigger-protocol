# Universal Trigger Protocol: core

**Draft 0.1. This is a concept.** No AI app or business supports it.

The Universal Trigger Protocol (UTP) starts a real-world task in the AI app a person already uses. They scan a code, tap a tag or click a link. Their app shows what will happen, they approve, and the result goes back to them and to the screen they used.

It covers any task: checking in, charging a car, rebooking a flight, filling in a form, ordering. For shopping, see [Shopping with UCP](shopping-with-ucp.md).

The JSON Schemas in [`packages/core/schemas`](../packages/core/schemas) define the exact fields. Where this page and a schema disagree, the schema wins. "Must" marks a requirement.

**One exception:** the schemas accept `http://` addresses so the demos can run on one computer (`--allow-localhost`). Everywhere else, every address must use `https://`, and an app must refuse `http://`.

## How it works

1. **Trigger.** The person scans, taps or clicks something that holds a normal `https` link.
2. **Task.** Their app opens the link and gets a signed description of the task.
3. **Approval.** The app checks the signature and shows an approval sheet.
4. **Submission.** After approval, the app sends only the approved details.
5. **Result.** The business returns a signed result and updates its own screen.

## Triggers

A trigger is whatever starts the task. **Every kind carries the same `https` link,** so everything after it works the same way, and a business can offer several at once.

| Trigger | Where it suits | How an AI app gets the link |
| :--- | :--- | :--- |
| QR code | Posters, TV ads, tables, screens | Its own scanner |
| NFC tag | Chargers, door signs, counters | Its own tag reader |
| Link or button | Websites, email, messages | The share sheet, or a pasted link |
| Product barcode | Packaging with a GS1 Digital Link | Its own scanner, if the brand's link returns a task |

Any other trigger works too, as long as it can carry a web link. The rules are the same for all of them:

- The link must use `https`. It must not contain personal details, because codes and tags are public.
- **An app must treat every trigger the same.** A tap is no more trustworthy than a scan: only the signature and domain count.
- An app must not act on a trigger alone. The person always approves first, even when the app would only open a web page.
- If the link turns out to be an ordinary web page, the app offers to open it. It must not say the domain is confirmed, because nobody signed the page.
- A printed code or fixed tag can stay in place for years, because each use fetches a new task. For a charger or kiosk, the business matches the link to whatever is happening there now.
- An app may follow up to two redirects, so short links work. It must check each address before opening it, and must refuse private and local ones. All other requests must refuse redirects.

The same link serves everyone. An app sends `Accept: application/universaltrigger-task+jwt` and gets the task. A browser gets a normal web page for the same task.

## The task

The task is a signed JWT (compact JWS) with type `universaltrigger-task+jwt`, signed with EdDSA or ES256.

```json task
{
  "universaltrigger": "0.1",
  "id": "tsk_example_checkin",
  "issuer": "https://harborview.example",
  "issuer_name": "Harborview Hotel",
  "issued_at": 1797890000,
  "expires_at": 1797890300,
  "type": "checkin",
  "title": "Check in",
  "summary": "Finds your booking and checks you in.",
  "place": "Harborview Hotel, San Francisco",
  "screen": {
    "session": "ses_example_01",
    "match_code": "47"
  },
  "asks": [
    {
      "field": "full_name",
      "label": "Full name",
      "reason": "To find your booking",
      "required": true
    },
    {
      "field": "booking_reference",
      "label": "Booking reference",
      "reason": "To find your booking",
      "required": true
    },
    {
      "field": "phone",
      "label": "Phone number",
      "reason": "For a text if your room changes",
      "required": false
    }
  ],
  "cost": {
    "kind": "free"
  },
  "action": {
    "type": "submit",
    "url": "https://harborview.example/checkin"
  },
  "result_to": [
    "person",
    "screen"
  ],
  "web_url": "https://harborview.example/checkin"
}
```

Rules the schema can't express:

- **`issuer` must be the site that served the task.** The app compares it with the final address after redirects. Without this rule, any site could sign as any business.
- **`web_url` and `action.url` must be on the issuer's own origin.**
- **A task lasts one hour at most.** The trigger itself can last for years.
- **`type` is for grouping and icons only.** Apps must handle types they don't know.
- **Unknown fields are refused,** so an app never hides a term it didn't understand.

### Actions

- **`submit`** sends the approved details to the business.
- **`ucp`** buys items through the business's UCP checkout.
- **`web`** opens `web_url`. Use it for tasks with a lot to browse, such as a menu.

Only `submit` tasks may have `asks` or a `cost`, and every `submit` task must state its cost, even when it is `free`.

### What the business asks for

Each entry in `asks` names one detail, why it's needed and whether it's required.

- The app may fill in known fields, such as `full_name`, from what the person has saved.
- `custom:` fields hold the business's own questions. The app must ask the person and must never fill them in itself.
- When `options` is present, the value must be one of them.
- **A task must not ask for secrets:** card numbers, passwords, PINs, one-time codes or government ID numbers. An app should refuse a task that does, and must not send a card number typed into a `custom:` question. No filter catches every wording, so the sheet must also mark these questions as the business's own.
- The saved details belong to one person. If the task is for someone else, such as a child, the app must ask instead of filling them in.
- Marketing consent must not be an ask, including a `custom:` one.

### Cost

`free`, `exact` or `up_to`. Use `up_to` when the final amount isn't known yet, such as EV charging. The business must not charge more than the amount shown. A task never carries card numbers: `paid_with` says how the business will charge, such as a card it already has on file.

## Proving who someone is

**UTP doesn't prove who the person is.** The business gets details that someone approved, and anyone who knows those details could have sent them. A name, booking reference or account number is often printed on a letter or in an email.

So **a business must not rely on these details alone** to charge a saved card, change a booking, or reveal anything personal such as a room number. It must also check something only the right person has. For example:

- Confirming through a phone number or email it already has on file.
- A personal link it sent there, which expires and works once.
- Someone checking ID at the desk.

This draft doesn't define how. The examples show one approach each: the hotel hands over the key against ID, the charger company texts the account holder, and the airline's link was sent to the phone on the booking.

## Keys

The business publishes its keys at `/.well-known/universaltrigger.json`, on the same origin as the task:

```json metadata
{
  "universaltrigger": "0.1",
  "issuer": "https://harborview.example",
  "keys": [
    { "kty": "OKP", "crv": "Ed25519", "kid": "2026-12", "x": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" }
  ]
}
```

To revoke a key, remove it or set `"status": "revoked"`.

## The approval sheet

The app must build the sheet in code from the checked fields. An AI model must not write or change any of it.

**The approval must happen on the person's own device, where the AI agent can't reach it,** such as behind Face ID. This matters most for agents that run in the cloud or control a browser: they may prepare a task, but must not be able to press Confirm.

The sheet must show:

- The business name, its domain and **"Domain confirmed"**. This means the domain signed the task. It doesn't mean the business is honest.
- A warning the first time the person uses that domain. It says that the business chose its own name and only the domain is confirmed.
- The task, the place and any notice.
- Each detail that will be shared, with its value and reason. For a standard field the app uses its own name, such as "Email", not the business's `label`. A `custom:` question is marked as the business's own words.
- Optional details, switched off, with the value and reason. If the app doesn't have the value, it asks for it only after the person chooses to share it.
- Details the app holds that this task doesn't get, as "Not shared".
- The price, "Up to" and the limit, or that there is no charge.
- The match code, when a screen is waiting.

If the app has to ask the person something before the sheet, it must first show which domain is asking.

**Confirm and Cancel must be the same size.** Confirm may be darker. Nothing may be approved without the person's action.

### Asking again

If the terms change after approval, the business answers `409` with a new task. The app must ask again if the price goes up. It must also ask again if anything else on the sheet changes, such as a new detail being requested or an item being renamed. A lower price alone needs no new approval.

If the person then cancels, the app must not say that nothing was shared, because the first submission already went out.

## The submission

```json submission
{
  "task": "<the exact signed task the person saw>",
  "decision": "approve",
  "values": {
    "full_name": "Alex Rivera",
    "booking_reference": "HV-4092"
  }
}
```

The app sends it to `action.url` with an `Idempotency-Key` header. **Once an approval has been sent, only a clear answer settles it.** That means a valid result, a `409` with a new task, or a refusal (`4xx`) of the first request. After anything else, such as a dropped connection, a server error or a result that doesn't verify, the app may repeat the request once with the same key. If that doesn't settle it, the app must say it doesn't know whether the task went through.

The business must check its own signature on `task` and refuse details it didn't ask for. If the person cancels, the app sends `"decision": "cancel"` with no values.

## The result

The result is a signed JWT with type `universaltrigger-result+jwt`. The app must check that it comes from the same issuer and has the same `task_id`.

```json result
{
  "universaltrigger": "0.1",
  "issuer": "https://harborview.example",
  "task_id": "tsk_example_checkin",
  "status": "done",
  "message": "You're checked in.",
  "reference": "HV-4092",
  "details": [
    {
      "label": "Your key",
      "value": "At the front desk, with your ID"
    }
  ],
  "finished_at": 1797890040
}
```

A result isn't a receipt. The business still sends its own confirmation or receipt.

## Sending the result to a screen

A kiosk or desk screen starts a new session for each person. The business links the task to its screen through `screen.session`, and updates its own screen when the task finishes.

- The screen must never show personal details. "You're checked in" is fine; a name or room number isn't.
- The trigger must not reveal anything that lets someone read the screen's feed.
- Each phone that opens the code gets its own task. The first success ends the session. A cancel or failure on one phone must not end it for anyone else, because a stranger can scan the same code. The business limits how many failures one session allows.
- The match code appears on both the screen and the sheet, so a person can notice a fake code or tag placed over the real one.

## Contact details

- The app sends the person's email or text copy of the result.
- The business gets contact details only when the task needs them or the person chooses to share them.
- Where it can, the app offers a relay email address.
- For deliveries, the business gets the recipient's name (`recipient_name`), and the sheet says so.

## Known limits

- **The phone itself opens triggers in the browser.** AI apps can support this first, with a scanner and tag reader inside the app and the share sheet. Opening a scan or tap straight in the person's chosen AI app would need native support from Apple or Google.
- **Only QR codes and plain links have been tried,** and only in the local demo. NFC tags and product barcodes should work the same way, but nobody has tested them.
- **Codes and tags can be copied.** Someone can open the link again from elsewhere, so using a trigger doesn't prove the person is there.
- **The match code doesn't prove someone is nearby.** A photo or video call can show it to someone else.
- **A real code can be moved.** Someone could stick stall 7's code on stall 6, and its signature would still be valid. The place and match code on the sheet are the only defence.
- **A lookalike domain can still sign,** and any site can call itself "Bank of America". The first-time warning helps, but doesn't prevent it.
- **Businesses that share a domain can't be told apart,** such as many hotels on one booking platform's site. Each needs its own domain or subdomain.
- **The format can't grow yet.** Apps refuse unknown fields, so adding one breaks older apps. A later draft needs a way to negotiate versions.
- **Health details need more than this.** The dentist example has no privacy notice, consent or signature. Get legal advice before using it for real.
- **Private-network checks read the address only.** A real app must also check the IP address a name resolves to.
- **There is no offline mode.** Tasks need a connection.

## Open questions

- How should a business learn that a person has proved who they are, in a way every app supports?
- How should long tasks report progress, such as a car that charges for 40 minutes?
- How could a business check identity documents, such as a driver's license?
- Should UCP carry table or kiosk context, so ordering could use it too?
