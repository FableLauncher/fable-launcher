// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { PageContainer } from "../components/layout/PageContainer";
import { ComingSoonPanel } from "../components/layout/ComingSoonPanel";
import { ServerCog } from "lucide-react";
import { useTranslation } from "react-i18next";

export function Servers() {
  const { t } = useTranslation("instances");

  return (
    <PageContainer>
      <div className="page-header"><div><p className="page-kicker">{t("servers.comingSoon")}</p><h2>{t("servers.title")}</h2></div></div>
      <ComingSoonPanel icon={ServerCog} title={t("servers.browserTitle")} description={t("servers.description")} />
    </PageContainer>
  );
}