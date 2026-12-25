// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { CreditCard, ShieldCheck, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { PageContainer } from "../components/layout/PageContainer";
import type { OfflineProfile } from "../types/instance";
import { hasReachedProfileLimit } from "../features/accounts/profileLimit";

interface AccountsProps {
  offlineProfile: OfflineProfile | null;
  onEditOfflineProfile: () => void;
  onShowToast: (message: string) => void;
  profileCount?: number;
  onProfileLimitReached?: () => void;
}

export function Accounts({ offlineProfile, onEditOfflineProfile, onShowToast, profileCount = 0, onProfileLimitReached }: AccountsProps) {
  const { t } = useTranslation("accounts");
  const profileLimitReached = hasReachedProfileLimit(profileCount);
  const accountTypes = [
    { id: "offline", type: t("page.offline"), name: offlineProfile?.username ?? t("page.notSet"), subtitle: t("page.localPlay"), active: true },
    { id: "microsoft", type: "Microsoft", name: t("page.microsoftAccount"), subtitle: t("page.authenticationPending"), active: false },
    { id: "demo", type: t("page.demo"), name: t("page.guestAccess"), subtitle: t("page.previewMode"), active: false },
  ];
  const activeProfile = offlineProfile ? t("page.playingAs", { username: offlineProfile.username }) : t("page.noOfflineProfile");

  return (
    <PageContainer>
      <div className="page-header">
        <div>
          <p className="page-kicker">{t("page.profiles")}</p>
          <h2>{t("page.accounts")}</h2>
        </div>
      </div>

      <div className="account-grid">
        <Card className="account-panel">
          <div className="account-panel-header">
            <div className="account-avatar large-account-avatar">
              <UserRound size={24} />
            </div>
            <div>
              <p className="page-kicker">{t("page.currentAccount")}</p>
              <h3>{offlineProfile?.username ?? t("page.offline")}</h3>
            </div>
          </div>

          <div className="account-meta-block">
            <span>UUID</span>
            <strong>{offlineProfile?.uuid ?? t("page.notAvailable")}</strong>
          </div>

          <div className="account-meta-block">
            <span>{t("page.accountType")}</span>
            <strong>{t("page.offline")}</strong>
          </div>

          <div className="account-actions">
            <Button type="button" variant="primary" onClick={onEditOfflineProfile}>
              {offlineProfile ? t("page.editProfile") : t("page.setUsername")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              className={profileLimitReached ? "is-profile-limit" : undefined}
              aria-disabled={profileLimitReached || undefined}
              onClick={() => profileLimitReached ? onProfileLimitReached?.() : onShowToast(t("page.microsoftAuthLater"))}
            >
              {t("page.addMicrosoft")}
            </Button>
          </div>
        </Card>

        <div className="account-list">
          {accountTypes.map((account) => (
            <Card key={account.id} className={`account-card ${account.active ? "active" : ""}`.trim()}>
              <div className="account-card-header">
                <div className="mini-badge">
                  {account.id === "offline" ? <ShieldCheck size={13} /> : account.id === "microsoft" ? <CreditCard size={13} /> : <UserRound size={13} />}
                </div>
                <div>
                  <h4>{account.type}</h4>
                  <small>{account.name}</small>
                </div>
              </div>
              <p>{account.subtitle}</p>
            </Card>
          ))}
        </div>
      </div>

      <Card className="settings-section">
        <h3>{t("page.status")}</h3>
        <p className="java-empty-state">{activeProfile}. {t("page.offlineCredentials")}</p>
      </Card>
    </PageContainer>
  );
}
