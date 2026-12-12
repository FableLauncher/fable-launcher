// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { ChevronRight, FolderOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import curseforgeLogo from "../../assets/providers/curseforge.svg";
import minecraftLauncherLogo from "../../assets/providers/minecraft-launcher.png";
import modrinthLogo from "../../assets/providers/modrinth.svg";
import type { ImportSource } from "../../features/instances/importFlow";
import { Modal } from "../ui/Modal";

type ImportSourceOption = {
  source: ImportSource;
  titleKey: string;
  descriptionKey: string;
} & (
  | { iconType: "lucide"; icon: typeof FolderOpen }
  | { iconType: "image"; logo: string }
);

const sourceOptions: ImportSourceOption[] = [
  {
    source: "computer",
    titleKey: "import.sourceMenu.options.computer.title",
    descriptionKey: "import.sourceMenu.options.computer.description",
    iconType: "lucide",
    icon: FolderOpen,
  },
  {
    source: "official",
    titleKey: "import.sourceMenu.options.official.title",
    descriptionKey: "import.sourceMenu.options.official.description",
    iconType: "image",
    logo: minecraftLauncherLogo,
  },
  {
    source: "curseforge",
    titleKey: "import.sourceMenu.options.curseforge.title",
    descriptionKey: "import.sourceMenu.options.curseforge.description",
    iconType: "image",
    logo: curseforgeLogo,
  },
  {
    source: "modrinth",
    titleKey: "import.sourceMenu.options.modrinth.title",
    descriptionKey: "import.sourceMenu.options.modrinth.description",
    iconType: "image",
    logo: modrinthLogo,
  },
];

interface ImportSourceDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (source: ImportSource) => void;
}

export function ImportSourceDialog({ isOpen, onClose, onSelect }: ImportSourceDialogProps) {
  const { t } = useTranslation("instances");

  return (
    <Modal
      isOpen={isOpen}
      title={t("import.sourceMenu.title")}
      onClose={onClose}
      className="import-source-modal"
    >
      <div className="import-source-content">
        <p className="import-source-description">{t("import.sourceMenu.description")}</p>
        <div className="import-source-options">
          {sourceOptions.map((option) => (
            <button
              key={option.source}
              type="button"
              className="import-source-option"
              data-import-source={option.source}
              onClick={() => onSelect(option.source)}
            >
              <span className="import-source-icon" aria-hidden="true">
                {option.iconType === "lucide"
                  ? <option.icon size={34} />
                  : <img className="import-source-logo" src={option.logo} alt="" draggable={false} />}
              </span>
              <span className="import-source-copy">
                <strong>{t(option.titleKey)}</strong>
                <small>{t(option.descriptionKey)}</small>
              </span>
              <span className="import-source-chevron" aria-hidden="true"><ChevronRight size={22} /></span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
