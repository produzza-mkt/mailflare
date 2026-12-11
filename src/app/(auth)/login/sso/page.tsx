import { authPageMetadata } from "../../auth-metadata";
import { SsoContinue } from "./sso-continue";

export const dynamic = "force-dynamic";

export const generateMetadata = () => authPageMetadata("auth.signIn");

/** Where the OIDC callback lands after a sign-in: finishes it in the browser (see `SsoContinue`). */
export default function SsoContinuePage() {
	return <SsoContinue />;
}
