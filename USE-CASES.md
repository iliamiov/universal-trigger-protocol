# Use cases

The Universal Trigger Protocol starts a task where you are and finishes it in the AI app you already use. The trigger can be a QR code, an NFC tag, a link or anything else that carries one.

**Check-in and shopping have localhost demos, using QR codes. The rest are examples only.**

| You're at | You scan, tap or click | You approve | You get back | Status |
| :--- | :--- | :--- | :--- | :--- |
| A hotel lobby | The QR code on the check-in screen | Sharing your name and booking reference | That you're checked in, on your phone and the screen. The desk hands you the key when you show ID | [Demo](examples/checkin.task.json) |
| A shoe ad on TV | The QR code on screen | Your size and color, the price, the address and how you pay | An order number | [Demo](examples/shop.task.json), mock shop |
| An EV charger | The NFC tag on stall 6 | Up to $35.00 on the card in your VoltGrid account. VoltGrid texts you to confirm | Confirmation that charging started | [Example](examples/charge.task.json) |
| An airport, flight cancelled | The link in the airline's cancellation text | One of the new flights offered | Your new booking | [Example](examples/rebook.task.json) |
| A dentist's front desk | The NFC tag on the counter | Sharing the details the form needs | Confirmation that they have your form | [Example](examples/form.task.json) |
| A café table | The QR code or NFC tag on the table | Opening the menu for table 4 | An order on the café's page | [Example](examples/table.task.json) |

## Where it fits

It helps when **the place matters** (this stall, this desk, this table) and **the business needs details you already have** (name, booking reference, allergies).

## Where it doesn't

- **Proving who you are.** Knowing a booking reference or account number isn't proof, so the business [must check something else too](spec/core.md#proving-who-someone-is).
- **Ordinary online shopping.** You're already in an app or a browser, and UCP covers the checkout.
- **Product links that only open a store page.** UCP's own shopping link does this.
- **Long menus and catalogs.** Those stay on the business's page. The café example only opens it, much as a normal QR code would.
- **Charging without an account.** The charger example needs one. Paying as a guest isn't covered yet.
- **Identity checks,** such as showing a driver's license. The draft has no way to do this yet.
