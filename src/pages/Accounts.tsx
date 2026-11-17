// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { CreditCard, ShieldCheck, UserRound } from "lucide-react";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { PageContainer } from "../components/layout/PageContainer";
import type { OfflineProfile } from "../types/instance";

interface AccountsProps {
  offlineProfile: OfflineProfile | null;
  onEditOfflineProfile: () => void;
  onShowToast: (message: string) => void;
}

export function Accounts({ offlineProfile, onEditOfflineProfile, onShowToast }: AccountsProps) {
  const accountTypes = [
    { id: "offline", type: "Offline", name: offlineProfile?.username ?? "Not set", subtitle: "Local play and testing", active: true },
    { id: "microsoft", type: "Microsoft", name: "Microsoft account", subtitle: "Authentication pending", active: false },
    { id: "demo", type: "Demo", name: "Guest access", subtitle: "Preview mode", active: false },
  ];
  const activeProfile = offlineProfile ? `Playing as ${offlineProfile.username}` : "No offline profile configured";

  return (
    <PageContainer>
      <div className="page-header">
        <div>
          <p className="page-kicker">Profiles</p>
          <h2>Accounts</h2>
        </div>
      </div>

      <div className="account-grid">
        <Card className="account-panel">
          <div className="account-panel-header">
            <div className="account-avatar large-account-avatar">
              <UserRound size={24} />
            </div>
            <div>
              <p className="page-kicker">Current account</p>
              <h3>{offlineProfile?.username ?? "Offline"}</h3>
            </div>
          </div>

          <div className="account-meta-block">
            <span>UUID</span>
            <strong>{offlineProfile?.uuid ?? "Not available"}</strong>
          </div>

          <div className="account-meta-block">
            <span>Account type</span>
            <strong>Offline</strong>
          </div>

          <div className="account-actions">
            <Button type="button" variant="primary" onClick={onEditOfflineProfile}>
              {offlineProfile ? "Edit Profile" : "Set Username"}
            </Button>
            <Button type="button" variant="secondary" onClick={() => onShowToast("Microsoft auth will be added later.")}>
              Add Microsoft
            </Button>
          </div>
        </Card>

        <div className="account-list">
          {accountTypes.map((account) => (
            <Card key={account.id} className={`account-card ${account.active ? "active" : ""}`.trim()}>
              <div className="account-card-header">
                <div className="mini-badge">
                  {account.type === "Offline" ? <ShieldCheck size={13} /> : account.type === "Microsoft" ? <CreditCard size={13} /> : <UserRound size={13} />}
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
        <h3>Account status</h3>
        <p className="java-empty-state">{activeProfile}. Offline credentials are persisted locally and can be upgraded to full authenticated accounts later.</p>
      </Card>
    </PageContainer>
  );
}
