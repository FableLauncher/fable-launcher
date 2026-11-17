// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { PageContainer } from "../components/layout/PageContainer";
import { ComingSoonPanel } from "../components/layout/ComingSoonPanel";
import { ServerCog } from "lucide-react";

export function Servers() {
  return (
    <PageContainer>
      <div className="page-header"><div><p className="page-kicker">Coming soon</p><h2>Servers</h2></div></div>
      <ComingSoonPanel icon={ServerCog} title="Server browser" description="Server discovery and connection tools are not available yet." />
    </PageContainer>
  );
}