import { PanelShell } from "@/components/panel/panel-shell";
import { NewCompanyForm } from "@/components/platform/new-company-form";
import { requirePlatformPage } from "@/components/platform/platform-gate";
import { readProviderHostConfig } from "@/modules/tenancy/provider-hostnames";

export const dynamic = "force-dynamic";

export default async function NewCompanyPage() {
  const actor = await requirePlatformPage();
  return (
    <PanelShell
      area="platform"
      accessState="allowed"
      expectedSessionId={actor.sessionId}
      title="Dodaj firmę"
      currentPath="/firmy"
    >
      <NewCompanyForm {...readProviderHostConfig()} />
    </PanelShell>
  );
}
