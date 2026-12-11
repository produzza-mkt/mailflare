import { refuseInTenancy } from "@/lib/tenancy";
import { GET as getUpdate } from "./GET";
import { PATCH as patchUpdate } from "./PATCH";
import { POST as postUpdate } from "./POST";

// The update check and update act on the whole server, not on one install: with multi-tenancy on they are not a
// tenant admin's to use (docs/multi-tenancy.md, "What a tenant admin cannot do"), so every method answers 404.
export async function GET(request: Request) {
	return refuseInTenancy() ?? getUpdate(request);
}

export async function POST(request: Request) {
	return refuseInTenancy() ?? postUpdate(request);
}

export async function PATCH(request: Request) {
	return refuseInTenancy() ?? patchUpdate(request);
}
