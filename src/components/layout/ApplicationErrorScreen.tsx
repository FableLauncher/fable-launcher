// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { CircleAlert } from "lucide-react";
import { Button } from "../ui/Button";

export type ApplicationErrorCopyKey =
  | "applicationError.title"
  | "applicationError.description"
  | "applicationError.goHome";

interface ApplicationErrorScreenProps {
  translate: (key: ApplicationErrorCopyKey) => string;
  onGoHome: () => void;
}

export function ApplicationErrorScreen({ translate, onGoHome }: ApplicationErrorScreenProps) {
  return (
    <section className="application-error-screen" role="alert" aria-labelledby="application-error-title">
      <CircleAlert className="application-error-icon" size={40} strokeWidth={1.6} aria-hidden="true" />
      <h1 id="application-error-title">{translate("applicationError.title")}</h1>
      <p>{translate("applicationError.description")}</p>
      <Button type="button" variant="primary" onClick={onGoHome}>
        {translate("applicationError.goHome")}
      </Button>
    </section>
  );
}
