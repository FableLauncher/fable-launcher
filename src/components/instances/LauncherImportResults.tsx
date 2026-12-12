// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { AlertTriangle, Check, ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import type { Instance } from "../../types/instance";

export interface LauncherImportFailure {
  profileId: string;
  profileName: string;
  message: string;
}

interface LauncherImportResultsProps {
  instances: Instance[];
  failures: LauncherImportFailure[];
  warnings: string[];
  onOpenInstance: (instanceId: string) => void;
  onBackToProfiles: () => void;
  onReturnToInstances: () => void;
}

export function LauncherImportResults({
  instances,
  failures,
  warnings,
  onOpenInstance,
  onBackToProfiles,
  onReturnToInstances,
}: LauncherImportResultsProps) {
  const { t } = useTranslation("instances");

  return (
    <div className="library-import-results" aria-live="polite">
      {instances.length > 0 ? <section className="library-import-result-group">
        <h4><Check size={16} aria-hidden="true" />{t("import.results.successHeading")}</h4>
        {instances.map((instance) => <article className="library-import-result-instance" key={instance.id}>
          <div className="library-import-result-copy">
            <strong>{instance.name}</strong>
            <small>{t("import.file.minecraftVersion", { version: instance.minecraftVersion })} · {instance.loader}{instance.loaderVersion ? ` ${instance.loaderVersion}` : ""}</small>
          </div>
          <Button type="button" variant="secondary" icon={<ExternalLink size={14} />} onClick={() => onOpenInstance(instance.id)}>
            {t("import.results.openInstance")}
          </Button>
        </article>)}
      </section> : null}
      {failures.length > 0 ? <section className="library-import-result-group" role="alert">
        <h4><AlertTriangle size={16} aria-hidden="true" />{t("import.results.failureHeading")}</h4>
        {failures.map((failure) => <article className="library-import-result-failure" key={failure.profileId}>
          <strong>{failure.profileName}</strong>
          <small>{failure.message}</small>
        </article>)}
      </section> : null}
      {warnings.length > 0 ? <section className="library-import-result-group">
        <h4>{t("import.results.warningHeading")}</h4>
        {warnings.map((warning, index) => <p className="library-import-result-warning" key={`${index}-${warning}`}>{warning}</p>)}
      </section> : null}
      <div className="modal-actions">
        {failures.length > 0 ? <Button type="button" variant="secondary" onClick={onBackToProfiles}>
          {t("import.results.backToProfiles")}
        </Button> : null}
        <Button type="button" onClick={onReturnToInstances}>
          {t("import.results.returnToInstances")}
        </Button>
      </div>
    </div>
  );
}
