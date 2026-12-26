import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { hotel } from "./hotel.ts";
import { startServer } from "./issuer.ts";
import { mockPay } from "./mockpay.ts";
import { shop } from "./shop.ts";

export { hotel, mockPay, shop, startServer };

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const hotelServer = await startServer(Number(process.env.HOTEL_PORT ?? 3400), hotel);
  const payServer = await startServer(Number(process.env.PAY_PORT ?? 3402), mockPay);
  const transport = process.env.SHOP_TRANSPORT === "mcp" ? "mcp" : "rest";
  const shopServer = await startServer(Number(process.env.SHOP_PORT ?? 3401), (origin) => shop(origin, { mockPayUrl: payServer.origin, transport }));
  console.log(`Hotel check-in screen: ${hotelServer.origin}/
Shop ad:               ${shopServer.origin}/ (UCP over ${transport.toUpperCase()})
Mock Pay (no money):   ${payServer.origin}

Open one in a browser, then pass the link under its QR code to the stand-in AI app:
  npm run app -- <link> --allow-localhost --details examples/my-details.json
For the shop, also add: --ucp-profile https://agent.example/profile --mock-pay ${payServer.origin}
Leave out --mock-pay to see the fallback, where you pay on the shop's page.`);
}
