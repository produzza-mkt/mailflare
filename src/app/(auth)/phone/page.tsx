import { authPageMetadata } from "../auth-metadata";
import { PhoneClient } from "./phone-client";

export const dynamic = "force-dynamic";

export const generateMetadata = () => authPageMetadata("phoneLink.title");

/** Where the QR code of Settings > Devices lands: sign in, install, turn notifications on. */
export default function PhonePage() {
	return <PhoneClient />;
}
