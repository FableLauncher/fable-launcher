// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const localeRoot = new URL("../src/i18n/locales/", import.meta.url);
const locales = ["en", "es", "de", "ru", "pt-BR"];
const namespaces = [
  "common",
  "navigation",
  "settings",
  "instances",
  "content",
  "accounts",
  "downloads",
  "errors",
  "notifications",
];
const pluralCategories = {
  en: ["one", "other"],
  es: ["one", "many", "other"],
  de: ["one", "other"],
  ru: ["one", "few", "many", "other"],
  "pt-BR": ["one", "many", "other"],
};

function localeFile(locale, namespace) {
  return new URL(`${locale}/${namespace}.json`, localeRoot);
}

function readCatalogue(locale, namespace) {
  const file = localeFile(locale, namespace);
  assert.ok(existsSync(file), `missing ${locale}/${namespace}.json`);
  return JSON.parse(readFileSync(file, "utf8"));
}

test("home hero copy resolves in every supported locale", async () => {
  const component = readFileSync(new URL("src/components/home/Hero.tsx", root), "utf8");
  assert.match(component, /useTranslation\("common"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Selected Minecraft instance", "Your next world starts here", "Create an instance to install Minecraft and choose a loader.", "Create Instance", "Selected instance hero", "Last Played", "Running", "Launching", "Stopping", "Last played {{value}}", "Never played", "Stop", "Launching...", "Stopping...", "Installing...", "Play", "Retry install", "Install Minecraft", "Instance settings"],
    es: ["Instancia de Minecraft seleccionada", "Tu próximo mundo comienza aquí", "Crea una instancia para instalar Minecraft y elegir un cargador.", "Crear instancia", "Instancia seleccionada destacada", "Jugado por última vez", "En ejecución", "Iniciando", "Deteniendo", "Jugado por última vez el {{value}}", "Nunca jugada", "Detener", "Iniciando...", "Deteniendo...", "Instalando...", "Jugar", "Reintentar instalación", "Instalar Minecraft", "Configuración de la instancia"],
    de: ["Ausgewählte Minecraft-Instanz", "Deine nächste Welt beginnt hier", "Erstelle eine Instanz, um Minecraft zu installieren und einen Loader auszuwählen.", "Instanz erstellen", "Ausgewählte Instanz hervorgehoben", "Zuletzt gespielt", "Wird ausgeführt", "Wird gestartet", "Wird gestoppt", "Zuletzt gespielt: {{value}}", "Noch nie gespielt", "Stoppen", "Wird gestartet...", "Wird gestoppt...", "Wird installiert...", "Spielen", "Installation wiederholen", "Minecraft installieren", "Instanz-Einstellungen"],
    ru: ["Выбранный экземпляр Minecraft", "Твой следующий мир начинается здесь", "Создайте экземпляр, чтобы установить Minecraft и выбрать загрузчик.", "Создать экземпляр", "Избранный экземпляр", "Последний запуск", "Запущено", "Запуск", "Остановка", "Последний запуск: {{value}}", "Ещё не запускалась", "Остановить", "Запуск...", "Остановка...", "Установка...", "Играть", "Повторить установку", "Установить Minecraft", "Настройки экземпляра"],
    "pt-BR": ["Instância de Minecraft selecionada", "Seu próximo mundo começa aqui", "Crie uma instância para instalar Minecraft e escolher um carregador.", "Criar instância", "Instância selecionada em destaque", "Última partida", "Em execução", "Iniciando", "Interrompendo", "Última partida: {{value}}", "Nunca jogada", "Parar", "Iniciando...", "Interrompendo...", "Instalando...", "Jogar", "Tentar instalar novamente", "Instalar Minecraft", "Configurações da instância"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "common");
    assert.deepEqual([
      t("hero.emptyAria"),
      t("hero.emptyTitle"),
      t("hero.emptyDescription"),
      t("hero.create"),
      t("hero.featuredAria"),
      t("hero.lastPlayed"),
      t("hero.running"),
      t("hero.launching"),
      t("hero.stopping"),
      t("hero.lastPlayedAt", { value: "{{value}}" }),
      t("hero.neverPlayed"),
      t("hero.stop"),
      t("hero.launchingAction"),
      t("hero.stoppingAction"),
      t("hero.installingAction"),
      t("hero.play"),
      t("hero.retryInstall"),
      t("hero.installMinecraft"),
      t("hero.instanceSettings"),
    ], strings);
  }
});

function flattenKeys(value, prefix = "") {
  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return child && typeof child === "object" && !Array.isArray(child)
      ? flattenKeys(child, path)
      : [path];
  }).sort();
}

test("locale preferences default to English and normalize invalid values to English", async () => {
  const detection = await import("../src/i18n/localeDetection.ts");

  assert.deepEqual(detection.SUPPORTED_LOCALES, locales);
  assert.equal(detection.normalizeSavedLocale(undefined), "en");
  assert.equal(detection.normalizeSavedLocale("fr-FR"), "en");
  assert.equal(detection.normalizeSavedLocale("system"), "en");
  for (const locale of locales) {
    assert.equal(detection.normalizeSavedLocale(locale), locale);
  }
});

test("navigation labels and combined queue accessibility text resolve in every supported locale", async () => {
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Home", "Library", "Browse", "Skins", "Downloads", "Settings", "Downloads, 2 active items"],
    es: ["Inicio", "Biblioteca", "Explorar", "Aspectos", "Descargas", "Configuración", "Descargas, 2 elementos activos"],
    de: ["Startseite", "Bibliothek", "Entdecken", "Spieler-Skins", "Herunterladen", "Einstellungen", "Herunterladen, 2 aktive Einträge"],
    ru: ["Главная", "Библиотека", "Обзор", "Скины", "Загрузки", "Настройки", "Загрузки, 2 активных элемента"],
    "pt-BR": ["Início", "Biblioteca", "Explorar", "Aparências", "Transferências", "Configurações", "Transferências, 2 itens ativos"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "navigation");
    assert.deepEqual([
      t("items.home"),
      t("items.library"),
      t("items.browse"),
      t("items.skins"),
      t("items.downloads"),
      t("items.settings"),
      t("labels.activeQueueAccessible", { label: t("items.downloads"), count: 2 }),
    ], strings);
  }
});

test("instance browser controls and empty states resolve in every supported locale", async () => {
  const component = readFileSync(new URL("src/components/instances/InstanceBrowser.tsx", root), "utf8");
  assert.match(component, /useTranslation/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Search instances", "Loading instances…", "No instances yet", "Create instance"],
    es: ["Buscar instancias", "Cargando instancias…", "Aún no hay instancias", "Crear instancia"],
    de: ["Instanzen suchen", "Instanzen werden geladen…", "Noch keine Instanzen", "Instanz erstellen"],
    ru: ["Поиск экземпляров", "Загрузка экземпляров…", "Пока нет экземпляров", "Создать экземпляр"],
    "pt-BR": ["Buscar instâncias", "Carregando instâncias…", "Ainda não há instâncias", "Criar instância"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("browser.search"),
      t("browser.loading"),
      t("browser.empty.libraryTitle"),
      t("browser.create"),
    ], strings);
  }
});

test("instance action menu labels and accessible names resolve in every supported locale", async () => {
  const component = readFileSync(new URL("src/components/instances/InstanceActionMenu.tsx", root), "utf8");
  assert.match(component, /useTranslation/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Export", "Duplicate", "Rename", "Repair", "Delete", "More actions for Example", "Example actions", "Duplicate instance", "Open folder", "Copy path", "Edit icon", "Add to group", "Add instance to group", "No groups yet"],
    es: ["Exportar", "Duplicar", "Renombrar", "Reparar", "Eliminar", "Más acciones para Example", "Acciones de Example", "Duplicar instancia", "Abrir carpeta", "Copiar ruta", "Editar icono", "Añadir al grupo", "Añadir instancia al grupo", "Aún no hay grupos"],
    de: ["Exportieren", "Duplizieren", "Umbenennen", "Reparieren", "Löschen", "Weitere Aktionen für Example", "Aktionen für Example", "Instanz duplizieren", "Ordner öffnen", "Pfad kopieren", "Symbol bearbeiten", "Zur Gruppe hinzufügen", "Instanz zur Gruppe hinzufügen", "Noch keine Gruppen"],
    ru: ["Экспортировать", "Дублировать", "Переименовать", "Восстановить", "Удалить", "Дополнительные действия для Example", "Действия: Example", "Дублировать экземпляр", "Открыть папку", "Копировать путь", "Изменить значок", "Добавить в группу", "Добавить экземпляр в группу", "Групп пока нет"],
    "pt-BR": ["Exportar", "Duplicar", "Renomear", "Reparar", "Excluir", "Mais ações para Example", "Ações de Example", "Duplicar instância", "Abrir pasta", "Copiar caminho", "Editar ícone", "Adicionar ao grupo", "Adicionar instância ao grupo", "Ainda não há grupos"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("libraryActions.actions.export"),
      t("libraryActions.actions.duplicate"),
      t("libraryActions.actions.rename"),
      t("libraryActions.actions.repair"),
      t("libraryActions.actions.delete"),
      t("libraryActions.moreActionsFor", { instanceName: "Example" }),
      t("libraryActions.instanceActions", { instanceName: "Example" }),
      t("libraryActions.duplicateInstance"),
      t("libraryActions.openFolder"),
      t("libraryActions.copyPath"),
      t("libraryActions.editIcon"),
      t("libraryActions.addToGroup"),
      t("libraryActions.addInstanceToGroup"),
      t("libraryActions.noGroups"),
    ], strings);
  }
});

test("accounts page copy resolves in every supported locale", async () => {
  const component = readFileSync(new URL("src/pages/Accounts.tsx", root), "utf8");
  assert.match(component, /useTranslation\("accounts"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Profiles", "Accounts", "Current account", "Account type", "Offline", "Not available", "Edit Profile", "Set Username", "Microsoft auth will be added later.", "Add Microsoft", "Account status", "Microsoft account", "Authentication pending", "Local play and testing", "Preview mode", "Playing as Example", "No offline profile configured", "Offline credentials are persisted locally and can be upgraded to full authenticated accounts later."],
    es: ["Perfiles", "Cuentas", "Cuenta actual", "Tipo de cuenta", "Sin conexión", "No disponible", "Editar perfil", "Establecer nombre de usuario", "La autenticación de Microsoft se añadirá más adelante.", "Añadir Microsoft", "Estado de la cuenta", "Cuenta Microsoft", "Autenticación pendiente", "Juego local y pruebas", "Modo de vista previa", "Jugando como Example", "No hay ningún perfil sin conexión configurado", "Las credenciales sin conexión se guardan localmente y se pueden actualizar a cuentas autenticadas completas más adelante."],
    de: ["Profile", "Konten", "Aktuelles Konto", "Kontotyp", "Lokal", "Nicht verfügbar", "Profil bearbeiten", "Benutzernamen festlegen", "Die Microsoft-Anmeldung wird später hinzugefügt.", "Microsoft hinzufügen", "Kontostatus", "Microsoft-Konto", "Authentifizierung ausstehend", "Lokales Spielen und Testen", "Vorschau-Modus", "Spiel als Example", "Kein Offline-Profil konfiguriert", "Offline-Anmeldedaten werden lokal gespeichert und können später auf vollständig authentifizierte Konten erweitert werden."],
    ru: ["Профили", "Учётные записи", "Текущая учётная запись", "Тип учётной записи", "Офлайн", "Недоступно", "Изменить профиль", "Задать имя пользователя", "Аутентификация Microsoft будет добавлена позже.", "Добавить Microsoft", "Состояние учётной записи", "Учётная запись Microsoft", "Ожидается аутентификация", "Локальная игра и тестирование", "Режим предпросмотра", "Игра за Example", "Офлайн-профиль не настроен", "Офлайн-данные сохраняются локально и позже могут быть преобразованы в полностью аутентифицированные учётные записи."],
    "pt-BR": ["Perfis", "Contas", "Conta atual", "Tipo de conta", "Conta local", "Não disponível", "Editar perfil", "Definir nome de usuário", "A autenticação da Microsoft será adicionada posteriormente.", "Adicionar Microsoft", "Status da conta", "Conta Microsoft", "Autenticação pendente", "Jogo local e testes", "Modo de prévia", "Jogando como Example", "Nenhum perfil offline configurado", "As credenciais offline são armazenadas localmente e podem ser atualizadas para contas autenticadas completas posteriormente."],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "accounts");
    assert.deepEqual([
      t("page.profiles"),
      t("page.accounts"),
      t("page.currentAccount"),
      t("page.accountType"),
      t("page.offline"),
      t("page.notAvailable"),
      t("page.editProfile"),
      t("page.setUsername"),
      t("page.microsoftAuthLater"),
      t("page.addMicrosoft"),
      t("page.status"),
      t("page.microsoftAccount"),
      t("page.authenticationPending"),
      t("page.localPlay"),
      t("page.previewMode"),
      t("page.playingAs", { username: "Example" }),
      t("page.noOfflineProfile"),
      t("page.offlineCredentials"),
    ], strings);
  }
});

test("account selector labels and legal notice resolve in every supported locale", async () => {
  const component = readFileSync(new URL("src/components/layout/AddAccountView.tsx", root), "utf8");
  const app = readFileSync(new URL("src/App.tsx", root), "utf8");
  assert.match(component, /useTranslation\("accounts"\)/);
  assert.match(component, /<Trans/);
  assert.match(app, /accountLoadError=\{accountStateError \? t\(accountStateError\) : null\}/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Close account selection", "Close", "Welcome to Fable Launcher", "Add a new account to continue", "Offline", "Try again", "By adding an account to Fable Launcher, you agree to our <terms>Terms of Service</terms> and acknowledge our <privacy>Privacy Policy</privacy>."],
    es: ["Cerrar selección de cuenta", "Cerrar", "Te damos la bienvenida a Fable Launcher", "Añade una cuenta nueva para continuar", "Sin conexión", "Intentar de nuevo", "Al añadir una cuenta a Fable Launcher, aceptas nuestros <terms>Términos del servicio</terms> y reconoces nuestra <privacy>Política de privacidad</privacy>."],
    de: ["Kontenauswahl schließen", "Schließen", "Willkommen bei Fable Launcher", "Füge ein neues Konto hinzu, um fortzufahren", "Lokales Konto", "Erneut versuchen", "Wenn du ein Konto zu Fable Launcher hinzufügst, stimmst du unseren <terms>Nutzungsbedingungen</terms> zu und bestätigst, dass du unsere <privacy>Datenschutzerklärung</privacy> zur Kenntnis genommen hast."],
    ru: ["Закрыть выбор учётной записи", "Закрыть", "Добро пожаловать в Fable Launcher", "Добавьте новую учётную запись, чтобы продолжить", "Офлайн", "Повторить попытку", "Добавляя учётную запись в Fable Launcher, вы соглашаетесь с нашими <terms>Условиями использования</terms> и подтверждаете, что ознакомились с <privacy>Политикой конфиденциальности</privacy>."],
    "pt-BR": ["Fechar seleção de conta", "Fechar", "Boas-vindas ao Fable Launcher", "Adicione uma nova conta para continuar", "Conta local", "Tentar novamente", "Ao adicionar uma conta ao Fable Launcher, você concorda com nossos <terms>Termos de Serviço</terms> e reconhece nossa <privacy>Política de Privacidade</privacy>."],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "accounts");
    assert.deepEqual([
      t("accountSelector.close"),
      t("accountSelector.closeTitle"),
      t("accountSelector.title"),
      t("accountSelector.subtitle"),
      t("accountSelector.offline"),
      t("accountSelector.retry"),
      t("accountSelector.legalNotice"),
    ], strings);
  }
});

test("instance library controls and empty states resolve in every supported locale", async () => {
  const component = readFileSync(new URL("src/pages/Instances.tsx", root), "utf8");
  assert.match(component, /useTranslation/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Library", "Search instances", "Sort by", "Ungrouped", "No instances in this group"],
    es: ["Biblioteca", "Buscar instancias", "Ordenar por", "Sin grupo", "No hay instancias en este grupo"],
    de: ["Bibliothek", "Instanzen suchen", "Sortieren nach", "Ohne Gruppe", "Keine Instanzen in dieser Gruppe"],
    ru: ["Библиотека", "Поиск экземпляров", "Сортировать по", "Без группы", "В этой группе нет экземпляров"],
    "pt-BR": ["Biblioteca", "Buscar instâncias", "Ordenar por", "Sem grupo", "Não há instâncias neste grupo"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("library.title"),
      t("library.search"),
      t("library.sortBy"),
      t("library.ungrouped"),
      t("library.empty.groupTitle"),
    ], strings);
  }
});

test("instance card layouts and status states resolve in every supported locale", async () => {
  const component = readFileSync(new URL("src/components/instances/InstanceCard.tsx", root), "utf8");
  assert.match(component, /useTranslation/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Running", "Launching", "Stopping", "Launch failed", "Installing", "Install failed", "Ready", "Not installed", "Waiting for version", "Never played", "Checking version", "Pinned", "Installation progress", "Select Example", "Minecraft"],
    es: ["En ejecución", "Iniciando", "Deteniendo", "Error al iniciar", "Instalando", "Error de instalación", "Listo", "No instalada", "Esperando la versión", "Nunca se ha jugado", "Comprobando versión", "Fijada", "Progreso de instalación", "Seleccionar Example", "Versión de Minecraft"],
    de: ["Wird ausgeführt", "Wird gestartet", "Wird gestoppt", "Start fehlgeschlagen", "Wird installiert", "Installation fehlgeschlagen", "Bereit", "Nicht installiert", "Warte auf Version", "Noch nie gespielt", "Version wird geprüft", "Angepinnt", "Installationsfortschritt", "Example auswählen", "Minecraft-Spiel"],
    ru: ["Запущено", "Запуск", "Остановка", "Ошибка запуска", "Установка", "Ошибка установки", "Готово", "Не установлено", "Ожидание версии", "Ещё не запускалась", "Проверка версии", "Закреплено", "Ход установки", "Выбрать Example", "Игра Minecraft"],
    "pt-BR": ["Em execução", "Iniciando", "Interrompendo", "Falha ao iniciar", "Instalando", "Falha na instalação", "Pronta", "Não instalada", "Aguardando versão", "Nunca jogada", "Verificando versão", "Fixada", "Progresso da instalação", "Selecionar Example", "Versão do Minecraft"],
  };
  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("card.status.running"),
      t("card.status.launching"),
      t("card.status.stopping"),
      t("card.status.launchFailed"),
      t("card.status.installing"),
      t("card.status.installFailed"),
      t("card.status.ready"),
      t("card.status.notInstalled"),
      t("card.waitingForVersion"),
      t("card.neverPlayed"),
      t("card.checkingVersion"),
      t("card.pinned"),
      t("card.installationProgress"),
      t("card.selectInstance", { instanceName: "Example" }),
      t("card.minecraft"),
    ], strings);
  }
});

test("instance detail tabs, states, and management dialogs resolve in every supported locale", async () => {
  const component = readFileSync(new URL("src/pages/InstanceDetail.tsx", root), "utf8");
  assert.match(component, /useTranslation/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Library", "Content", "Files", "Worlds", "Logs", "Share", "Console", "Play", "Instance overview", "Manage instance", "Duplicate instance", "Export instance", "Loading files…", "No worlds found", "Minecraft logs", "No logs yet"],
    es: ["Biblioteca", "Contenido", "Archivos", "Mundos", "Registros", "Compartir", "Consola", "Jugar", "Resumen de la instancia", "Gestionar instancia", "Duplicar instancia", "Exportar instancia", "Cargando archivos…", "No se encontraron mundos", "Registros de Minecraft", "Aún no hay registros"],
    de: ["Bibliothek", "Inhalt", "Dateien", "Welten", "Protokolle", "Teilen", "Konsole", "Spielen", "Instanzübersicht", "Instanz verwalten", "Instanz duplizieren", "Instanz exportieren", "Dateien werden geladen…", "Keine Welten gefunden", "Minecraft-Protokolle", "Noch keine Protokolle"],
    ru: ["Библиотека", "Содержимое", "Файлы", "Миры", "Журналы", "Поделиться", "Консоль", "Играть", "Обзор экземпляра", "Управление экземпляром", "Дублировать экземпляр", "Экспортировать экземпляр", "Загрузка файлов…", "Миры не найдены", "Журналы Minecraft", "Журналов пока нет"],
    "pt-BR": ["Biblioteca", "Conteúdo", "Arquivos", "Mundos", "Registros", "Compartilhar", "Terminal", "Jogar", "Visão geral da instância", "Gerenciar instância", "Duplicar instância", "Exportar instância", "Carregando arquivos…", "Nenhum mundo encontrado", "Registros do Minecraft", "Ainda não há registros"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("detail.breadcrumbLibrary"),
      t("detail.tabs.content"),
      t("detail.tabs.files"),
      t("detail.tabs.worlds"),
      t("detail.tabs.logs"),
      t("detail.tabs.share"),
      t("detail.actions.console"),
      t("detail.actions.play"),
      t("detail.overview.title"),
      t("detail.manage.title"),
      t("detail.manage.duplicate"),
      t("detail.manage.export"),
      t("detail.files.loading"),
      t("detail.worlds.emptyTitle"),
      t("detail.logs.title"),
      t("detail.logs.emptyTitle"),
    ], strings);
  }
});

test("instance import wizard labels and dynamic messages resolve in every supported locale", async () => {
  const component = readFileSync(new URL("../src/components/instances/InstanceImportDialog.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation/);
  assert.match(component, /t\("import\.title\.modpack"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Import Modpack", "Import from a launcher", "Choose file", "No profiles found", "No Minecraft Launcher installation was found in its standard or configured locations. Choose its profiles or instances folder to continue.", "2 files", "2 selected", "Profile Skyblock: Unable to import the selected profiles."],
    es: ["Importar modpack", "Importar desde un launcher", "Elegir archivo", "No se encontraron perfiles", "No se encontró ninguna instalación de Minecraft Launcher en las ubicaciones habituales o configuradas. Elige su carpeta de perfiles o instancias para continuar.", "2 archivos", "2 seleccionados", "Perfil Skyblock: No se pudieron importar los perfiles seleccionados."],
    de: ["Modpack importieren", "Aus einem Launcher importieren", "Datei auswählen", "Keine Profile gefunden", "Unter den Standard- oder konfigurierten Speicherorten wurde keine Installation von Minecraft Launcher gefunden. Wähle den Profil- oder Instanzordner aus, um fortzufahren.", "2 Dateien", "2 ausgewählt", "Profil Skyblock: Die ausgewählten Profile konnten nicht importiert werden."],
    ru: ["Импортировать модпак", "Импорт из лаунчера", "Выбрать файл", "Профили не найдены", "В стандартных или настроенных расположениях не найдена установка Minecraft Launcher. Выберите папку профилей или экземпляров, чтобы продолжить.", "2 файла", "Выбрано 2 профиля", "Профиль Skyblock: Не удалось импортировать выбранные профили."],
    "pt-BR": ["Importar modpack", "Importar de um launcher", "Escolher arquivo", "Nenhum perfil encontrado", "Nenhuma instalação do Minecraft Launcher foi encontrada nos locais padrão ou configurados. Escolha a pasta de perfis ou instâncias para continuar.", "2 arquivos", "2 selecionados", "Perfil Skyblock: Não foi possível importar os perfis selecionados."],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("import.title.modpack"),
      t("import.title.launchers"),
      t("import.actions.chooseFile"),
      t("import.profiles.noneFound"),
      t("import.errors.noLauncherInstallation", { launcherName: "Minecraft Launcher" }),
      t("import.file.fileCount", { count: 2 }),
      t("import.profiles.selected", { count: 2 }),
      t("import.profiles.profileFailure", {
        profileName: "Skyblock",
        error: t("import.errors.importProfiles"),
      }),
    ], strings);
  }
});

test("import source picker labels resolve in every supported locale", async () => {
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Import", "Choose where you want to import from", "Choose from computer", "Import a modpack or supported file from your computer", "Official launcher", "Bring profiles over from the official launcher", "CurseForge app", "Bring instances over from the CurseForge app", "Modrinth app", "Bring instances over from the Modrinth App"],
    es: ["Importar", "Elige de dónde quieres importar", "Elegir desde el ordenador", "Importa un modpack o archivo compatible desde tu ordenador", "Launcher oficial", "Importa perfiles del launcher oficial", "App de CurseForge", "Importa instancias de la app de CurseForge", "App de Modrinth", "Importa instancias de la Modrinth App"],
    de: ["Importieren", "Wähle aus, woher du importieren möchtest", "Vom Computer auswählen", "Importiere ein Modpack oder eine unterstützte Datei von deinem Computer", "Offizieller Launcher", "Übernimm Profile aus dem offiziellen Launcher", "CurseForge-App", "Übernimm Instanzen aus der CurseForge-App", "Modrinth-App", "Übernimm Instanzen aus der Modrinth App"],
    ru: ["Импорт", "Выберите, откуда импортировать", "Выбрать на компьютере", "Импортировать модпак или поддерживаемый файл с компьютера", "Официальный лаунчер", "Импортировать профили из официального лаунчера", "Приложение CurseForge", "Импортировать экземпляры из приложения CurseForge", "Приложение Modrinth", "Импортировать экземпляры из приложения Modrinth"],
    "pt-BR": ["Importar", "Escolha de onde você quer importar", "Escolher do computador", "Importe um modpack ou arquivo compatível do computador", "Launcher oficial", "Traga perfis do launcher oficial", "App CurseForge", "Traga instâncias do app CurseForge", "App Modrinth", "Traga instâncias do app Modrinth"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("import.sourceMenu.title"),
      t("import.sourceMenu.description"),
      t("import.sourceMenu.options.computer.title"),
      t("import.sourceMenu.options.computer.description"),
      t("import.sourceMenu.options.official.title"),
      t("import.sourceMenu.options.official.description"),
      t("import.sourceMenu.options.curseforge.title"),
      t("import.sourceMenu.options.curseforge.description"),
      t("import.sourceMenu.options.modrinth.title"),
      t("import.sourceMenu.options.modrinth.description"),
    ], strings);
  }
});

test("launcher import capability notice resolves in every supported locale", async () => {
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: "Mods, configurations, resource packs, shader packs, worlds, and supported options files from the selected profile are copied into Fable. Source files are left unchanged; mod-provider matching is not included.",
    es: "Los mods, las configuraciones, los paquetes de recursos, los shaders, los mundos y los archivos de opciones compatibles del perfil seleccionado se copian en Fable. Los archivos de origen no se modifican; no se incluye la vinculación de mods con proveedores.",
    de: "Mods, Konfigurationen, Ressourcenpakete, Shader, Welten und unterstützte Optionsdateien des ausgewählten Profils werden nach Fable kopiert. Quelldateien bleiben unverändert; eine Zuordnung von Mods zu Anbietern ist nicht enthalten.",
    ru: "Моды, конфигурации, наборы ресурсов, шейдеры, миры и поддерживаемые файлы настроек выбранного профиля копируются в Fable. Исходные файлы не изменяются; сопоставление модов с поставщиками не выполняется.",
    "pt-BR": "Mods, configurações, pacotes de recursos, shaders, mundos e arquivos de opções compatíveis do perfil selecionado são copiados para o Fable. Os arquivos de origem permanecem inalterados; a vinculação de mods a provedores não está incluída.",
  };

  for (const [locale, text] of Object.entries(expected)) {
    assert.equal(i18n.getFixedT(locale, "instances")("import.profiles.capabilitiesNotice"), text);
  }
});

test("launcher import result actions resolve in every supported locale", async () => {
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Import results", "Imported instances", "Could not import", "Notes", "Open instance", "Back to profiles", "Return to Instances"],
    es: ["Resultados de importación", "Instancias importadas", "No se pudo importar", "Notas", "Abrir instancia", "Volver a los perfiles", "Volver a Instancias"],
    de: ["Importergebnisse", "Importierte Instanzen", "Import fehlgeschlagen", "Hinweise", "Instanz öffnen", "Zurück zu Profilen", "Zurück zu Instanzen"],
    ru: ["Результаты импорта", "Импортированные экземпляры", "Не удалось импортировать", "Примечания", "Открыть экземпляр", "Назад к профилям", "Вернуться к экземплярам"],
    "pt-BR": ["Resultados da importação", "Instâncias importadas", "Não foi possível importar", "Observações", "Abrir instância", "Voltar aos perfis", "Voltar para Instâncias"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("import.results.title"),
      t("import.results.successHeading"),
      t("import.results.failureHeading"),
      t("import.results.warningHeading"),
      t("import.results.openInstance"),
      t("import.results.backToProfiles"),
      t("import.results.returnToInstances"),
    ], strings);
  }
});

test("Java Manager controls and dynamic operation messages resolve in every locale", async () => {
  const component = readFileSync(new URL("../src/components/settings/JavaManager.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation\("settings"\)/);
  assert.doesNotMatch(component, /progress\.phase/);
  assert.doesNotMatch(component, /setError\(typeof installError === "string"/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Java Manager", "Installing Java 21", "Java 21 installed. Its preferred-runtime setting will apply when you save Settings.", "Java 21 was installed from Eclipse Temurin instead of Mojang because the requested source was unavailable.", "Unable to install Java 21. You can retry the installation."],
    es: ["Administrador de Java", "Instalando Java 21", "Java 21 se instaló. La preferencia de entorno se aplicará al guardar los ajustes.", "Java 21 se instaló desde Eclipse Temurin en lugar de Mojang porque la fuente solicitada no estaba disponible.", "No se pudo instalar Java 21. Puedes volver a intentarlo."],
    de: ["Java-Verwaltung", "Java 21 wird installiert", "Java 21 wurde installiert. Die bevorzugte Laufzeitumgebung wird nach dem Speichern der Einstellungen verwendet.", "Java 21 wurde von Eclipse Temurin statt von Mojang installiert, da die angeforderte Quelle nicht verfügbar war.", "Java 21 konnte nicht installiert werden. Du kannst es erneut versuchen."],
    ru: ["Диспетчер Java", "Установка Java 21", "Java 21 установлена. Выбранная среда выполнения будет применена после сохранения настроек.", "Java 21 установлена из источника Eclipse Temurin вместо Mojang, поскольку запрошенный источник недоступен.", "Не удалось установить Java 21. Попробуйте установить её ещё раз."],
    "pt-BR": ["Gerenciador de Java", "Instalando Java 21", "O Java 21 foi instalado. A preferência de ambiente será aplicada ao salvar as configurações.", "O Java 21 foi instalado de Eclipse Temurin em vez de Mojang porque a fonte solicitada estava indisponível.", "Não foi possível instalar o Java 21. Você pode tentar novamente."],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "settings");
    assert.deepEqual([
      t("javaManager.title"),
      t("javaManager.progress.installing", { major: 21 }),
      t("javaManager.notices.installed", { major: 21 }),
      t("javaManager.notices.installedFromFallback", {
        major: 21,
        source: "Eclipse Temurin",
        requestedSource: "Mojang",
      }),
      t("javaManager.errors.install", { major: 21 }),
    ], strings);
  }
});

test("Download queue states, errors, and accessible labels resolve in every locale", async () => {
  const page = readFileSync(new URL("../src/pages/Downloads.tsx", import.meta.url), "utf8");
  assert.match(page, /useTranslation\("downloads"\)/);
  assert.match(page, /statusKeys\[job\.status\]/);
  assert.match(page, /installationErrorKey\(job\.error, job\.status\)/);
  assert.match(page, /new Intl\.NumberFormat\(locale, \{ style: "percent", maximumFractionDigits: 0 \}\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Downloads", "Downloading", "Resolving dependencies", "Resource packs", "Resource packs update", "Cancel Sodium", "Overall progress", "Installation failed. Check the launcher logs for details."],
    es: ["Descargas", "Descargando", "Resolviendo dependencias", "paquetes de recursos", "Actualización de paquetes de recursos", "Cancelar Sodium", "Progreso general:", "La instalación falló. Consulta los registros del launcher para obtener detalles."],
    de: ["Herunterladen", "Wird heruntergeladen", "Abhängigkeiten werden aufgelöst", "Ressourcenpakete", "Update für Ressourcenpakete", "Sodium abbrechen", "Gesamtfortschritt:", "Die Installation ist fehlgeschlagen. Weitere Informationen findest du in den Launcher-Protokollen."],
    ru: ["Загрузки", "Загрузка", "Разрешение зависимостей", "Пакеты ресурсов", "Обновление: Пакеты ресурсов", "Отменить Sodium", "Общий прогресс:", "Не удалось выполнить установку. Подробности см. в журналах лаунчера."],
    "pt-BR": ["Transferências", "Baixando", "Resolvendo dependências", "pacotes de recursos", "Atualização de pacotes de recursos", "Cancelar Sodium", "Progresso geral:", "Falha na instalação. Consulte os logs do launcher para ver os detalhes."],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "downloads");
    const formattedPercentage = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(0.72);
    assert.deepEqual([
      t("page.title"),
      t("status.downloading"),
      t("status.resolving"),
      t("contentTypes.resourcepack"),
      t("kinds.contentUpdate", { type: t("contentTypes.resourcepack") }),
      t("actions.cancelProject", { projectTitle: "Sodium" }),
      t("progress.overall", { percentage: formattedPercentage }),
      t("errors.generic"),
    ], [...strings.slice(0, 6), `${strings[6]} ${formattedPercentage}`, strings[7]]);
  }
});

test("Servers placeholder copy resolves in every locale", async () => {
  const page = readFileSync(new URL("../src/pages/Servers.tsx", import.meta.url), "utf8");
  assert.match(page, /useTranslation\("instances"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Coming soon", "Servers", "Server browser", "Server discovery and connection tools are not available yet."],
    es: ["Próximamente", "Servidores", "Explorador de servidores", "Las herramientas para descubrir servidores y conectarse a ellos aún no están disponibles."],
    de: ["Demnächst", "Server", "Server-Browser", "Werkzeuge zum Entdecken und Verbinden mit Servern sind noch nicht verfügbar."],
    ru: ["Скоро", "Серверы", "Каталог серверов", "Инструменты поиска серверов и подключения к ним пока недоступны."],
    "pt-BR": ["Em breve", "Servidores", "Navegador de servidores", "As ferramentas de descoberta e conexão com servidores ainda não estão disponíveis."],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("servers.comingSoon"),
      t("servers.title"),
      t("servers.browserTitle"),
      t("servers.description"),
    ], strings);
  }
});

test("project details UI resolves localized labels, plurals, and dynamic provider data", async () => {
  const component = readFileSync(new URL("../src/components/content/ProjectDetails.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation\("content"\)/);
  assert.match(component, /projectDetails\.versions\.summary/);
  assert.match(component, /projectDetails\.authorLine/);
  assert.match(component, /projectDetails\.projectTypes/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Loading project details…", "2 of 5 versions", "1 of 1 version", "Install Skyblock", "by Creator42 · Modrinth", "Modpack", "Loader", "Mod", "Shader"],
    es: ["Cargando los detalles del proyecto…", "2 de 5 versiones", "1 de 1 versión", "Instalar Skyblock", "por Creator42 · Modrinth", "Paquete de mods", "Cargador de mods", "Mod de Minecraft", "Paquete de sombreadores"],
    de: ["Projektdetails werden geladen…", "2 von 5 Versionen", "1 von 1 Version", "Skyblock installieren", "von Creator42 · Modrinth", "Mod-Paket", "Mod-Loader", "Modifikation", "Grafikfilter"],
    ru: ["Загрузка сведений о проекте…", "2 из 5 версий", "1 из 1 версии", "Установить Skyblock", "Автор: Creator42 · Modrinth", "Модпак", "Загрузчик", "Мод", "Шейдер"],
    "pt-BR": ["Carregando detalhes do projeto…", "2 de 5 versões", "1 de 1 versão", "Instalar Skyblock", "por Creator42 · Modrinth", "Pacote de mods", "Carregador de mods", "Mod de Minecraft", "Pacote de shaders"],
  };

  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "content");
    assert.deepEqual([
      t("projectDetails.states.loading"),
      t("projectDetails.versions.summary", { visible: 2, count: 5 }),
      t("projectDetails.versions.summary", { visible: 1, count: 1 }),
      t("projectDetails.install.title", { projectTitle: "Skyblock" }),
      t("projectDetails.authorLine", { author: "Creator42", provider: "Modrinth" }),
      t("projectDetails.projectTypes.modpack"),
      t("projectDetails.filters.loader"),
      t("projectDetails.projectTypes.mod"),
      t("projectDetails.projectTypes.shader"),
    ], strings);
  }
});

test("project details errors show localized guidance instead of raw provider exceptions", async () => {
  const component = readFileSync(new URL("../src/components/content/ProjectDetails.tsx", import.meta.url), "utf8");
  assert.match(component, /t\("projectDetails\.errors\.loadFailed"\)/);
  assert.doesNotMatch(component, /<span>\{error/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: "Could not load project details. Check your connection and try again.",
    es: "No se pudieron cargar los detalles del proyecto. Comprueba tu conexión e inténtalo de nuevo.",
    de: "Die Projektdetails konnten nicht geladen werden. Prüfe deine Internetverbindung und versuche es erneut.",
    ru: "Не удалось загрузить сведения о проекте. Проверьте подключение к интернету и повторите попытку.",
    "pt-BR": "Não foi possível carregar os detalhes do projeto. Verifique sua conexão e tente novamente.",
  };
  for (const locale of locales) {
    assert.equal(i18n.getFixedT(locale, "content")("projectDetails.errors.loadFailed"), expected[locale]);
  }
});

test("content provider selector localizes labels and availability while preserving provider names", async () => {
  const component = readFileSync(new URL("../src/components/content/ContentProviderSelect.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation\("content"\)/);
  assert.match(component, /providerSelect\.badges/);
  assert.match(component, /name: "Modrinth"/);
  assert.match(component, /name: "CurseForge"/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Source", "Content source: Modrinth", "Content providers", "Available", "Coming Soon"],
    es: ["Fuente", "Fuente de contenido: Modrinth", "Proveedores de contenido", "Disponible", "Próximamente"],
    de: ["Quelle", "Inhaltsquelle: Modrinth", "Inhaltsanbieter", "Verfügbar", "Demnächst"],
    ru: ["Источник", "Источник контента: Modrinth", "Поставщики контента", "Доступен", "Скоро"],
    "pt-BR": ["Fonte", "Fonte de conteúdo: Modrinth", "Provedores de conteúdo", "Disponível", "Em breve"],
  };
  for (const locale of locales) {
    const t = i18n.getFixedT(locale, "content");
    assert.deepEqual([
      t("providerSelect.source"),
      t("providerSelect.sourceAria", { name: "Modrinth" }),
      t("providerSelect.providersAria"),
      t("providerSelect.badges.available"),
      t("providerSelect.badges.comingSoon"),
    ], expected[locale]);
  }
});

test("Browse labels and dynamic result states resolve in every supported locale", async () => {
  const component = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation\("content"\)/);
  assert.match(component, /browse\.installationStatus/);
  assert.match(component, /browse\.results\.count/);
  assert.doesNotMatch(component, /t\(scopedState\.message\.key,\s*scopedState\.message\.values\)/);
  assert.doesNotMatch(component, /t\(installDialogError\.key,\s*installDialogError\.values\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Browse", "Modpacks", "1 result", "2 results", "1 project", "2 projects", "Showing Recently Updated", "Find and install amazing content from Modrinth.", "Installing to: Main · 1.21.1 · Fabric", "Showing 2 of 12 projects", "Resolving…", "No compatible version of Skyblock is available for Main.", "Search Modrinth projects..."],
    es: ["Explorar", "Paquetes de mods", "1 resultado", "2 resultados", "1 proyecto", "2 proyectos", "Mostrando los proyectos actualizados recientemente", "Encuentra e instala contenido de Modrinth.", "Instalando en: Main · 1.21.1 · Fabric", "Se muestran 2 de 12 proyectos", "Buscando versión…", "No hay una versión compatible de Skyblock para Main.", "Buscar proyectos de Modrinth..."],
    de: ["Durchsuchen", "Mod-Pakete", "1 Ergebnis", "2 Ergebnisse", "1 Projekt", "2 Projekte", "Zuletzt aktualisierte Projekte", "Finde und installiere Inhalte von Modrinth.", "Installation in: Main · 1.21.1 · Fabric", "2 von 12 Projekten werden angezeigt", "Version wird ermittelt…", "Für Main ist keine kompatible Version von Skyblock verfügbar.", "Projekte von Modrinth suchen..."],
    ru: ["Каталог", "Сборки модов", "1 результат", "2 результата", "1 проект", "2 проекта", "Недавно обновлённые проекты", "Находите и устанавливайте контент из Modrinth.", "Установка в: Main · 1.21.1 · Fabric", "Показано 2 из 12 проектов", "Поиск версии…", "Для экземпляра «Main» нет совместимой версии проекта «Skyblock».", "Поиск проектов в Modrinth..."],
    "pt-BR": ["Explorar", "Pacotes de mods", "1 resultado", "2 resultados", "1 projeto", "2 projetos", "Exibindo projetos atualizados recentemente", "Encontre e instale conteúdo do Modrinth.", "Instalando em: Main · 1.21.1 · Fabric", "Exibindo 2 de 12 projetos", "Verificando versão…", "Não há uma versão compatível de Skyblock para Main.", "Pesquisar projetos do Modrinth..."],
  };
  for (const locale of locales) {
    const t = i18n.getFixedT(locale, "content");
    assert.deepEqual([
      t("browse.page.title"),
      t("browse.categories.modpacks"),
      t("browse.results.count", { count: 1, formattedCount: "1" }),
      t("browse.results.count", { count: 2, formattedCount: "2" }),
      t("browse.results.projectCount", { count: 1, formattedCount: "1" }),
      t("browse.results.projectCount", { count: 2, formattedCount: "2" }),
      t("browse.results.heading.updated"),
      t("browse.page.description", { provider: "Modrinth" }),
      t("browse.page.installingTo", { name: "Main", minecraftVersion: "1.21.1", loader: "Fabric" }),
      t("browse.results.paginationSummary", { visible: "2", count: 12, formattedCount: "12" }),
      t("browse.installationStatus.resolving"),
      t("browse.installDialog.noCompatibleVersion", { projectTitle: "Skyblock", instanceName: "Main" }),
      t("browse.page.searchPlaceholder", { provider: "Modrinth" }),
    ], expected[locale]);
  }
  const vanillaOption = {
    en: "Vanilla",
    es: "Sin cargador",
    de: "Ohne Loader",
    ru: "Без загрузчика",
    "pt-BR": "Sem carregador",
  };
  for (const locale of locales) {
    assert.equal(i18n.getFixedT(locale, "content")("browse.filters.vanilla"), vanillaOption[locale]);
  }
});

test("Minecraft Console controls and generated status text resolve in every supported locale", async () => {
  const component = readFileSync(new URL("../src/pages/MinecraftConsole.tsx", import.meta.url), "utf8");
  const entryPoint = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation\("instances"\)/);
  assert.match(entryPoint, /instances:console\.errors\.frontendFailure/);
  assert.doesNotMatch(entryPoint, /\{this\.state\.error\}/);
  assert.doesNotMatch(component, /formatTimestamp\(line\.timestamp\)\}/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Mounting console interface…", "Running", "Unable to load the Minecraft console session.", "2 lines captured", "Errors: 2", "Exited · Exit code 1"],
    es: ["Iniciando la interfaz de la consola…", "En ejecución", "No se pudo cargar la sesión de la consola de Minecraft.", "2 líneas capturadas", "Errores: 2", "Finalizada · Código de salida 1"],
    de: ["Konsolenoberfläche wird gestartet…", "Läuft", "Die Minecraft-Konsolensitzung konnte nicht geladen werden.", "2 Zeilen erfasst", "Fehler: 2", "Beendet · Beendigungscode 1"],
    ru: ["Запуск интерфейса консоли…", "Работает", "Не удалось загрузить сеанс консоли Minecraft.", "Записано 2 строки", "Ошибки: 2", "Завершён · Код выхода 1"],
    "pt-BR": ["Iniciando a interface do console…", "Em execução", "Não foi possível carregar a sessão do console do Minecraft.", "2 linhas capturadas", "Erros: 2", "Encerrada · Código de saída 1"],
  };
  for (const locale of locales) {
    const t = i18n.getFixedT(locale, "instances");
    const sessionState = t("console.states.exited");
    assert.deepEqual([
      t("console.status.mounting"),
      t("console.states.running"),
      t("console.errors.loadSession"),
      t("console.footer.capturedLines", { count: 2, formattedCount: "2" }),
      t("console.footer.errors", { count: 2, formattedCount: "2" }),
      t("console.footer.stateWithExitCode", { state: sessionState, exitCode: 1 }),
    ], expected[locale]);
  }
  const singularCounts = {
    en: ["1 line captured", "Error: 1"],
    es: ["1 línea capturada", "Fallo: 1"],
    de: ["1 Zeile erfasst", "Fehler: 1"],
    ru: ["Записана 1 строка", "Ошибка: 1"],
    "pt-BR": ["1 linha capturada", "Erro: 1"],
  };
  for (const locale of locales) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("console.footer.capturedLines", { count: 1, formattedCount: "1" }),
      t("console.footer.errors", { count: 1, formattedCount: "1" }),
    ], singularCounts[locale]);
  }
});

test("instance creation and action dialogs resolve dynamic validation copy in every locale", async () => {
  const component = readFileSync(new URL("../src/components/instances/InstanceDialogs.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation\("instances"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["New Instance", "Instance name", "No compatible Fabric versions are available for Minecraft 1.20.1.", "Rename Instance", "Save Settings"],
    es: ["Nueva instancia", "Nombre de la instancia", "No hay versiones compatibles de Fabric para Minecraft 1.20.1.", "Renombrar instancia", "Guardar ajustes"],
    de: ["Neue Instanz", "Instanzname", "Für Minecraft 1.20.1 sind keine kompatiblen Fabric-Versionen verfügbar.", "Instanz umbenennen", "Einstellungen speichern"],
    ru: ["Новый экземпляр", "Имя экземпляра", "Для Minecraft 1.20.1 нет совместимых версий Fabric.", "Переименовать экземпляр", "Сохранить настройки"],
    "pt-BR": ["Nova instância", "Nome da instância", "Não há versões compatíveis do Fabric para o Minecraft 1.20.1.", "Renomear instância", "Salvar configurações"],
  };
  for (const locale of locales) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("createDialog.title"),
      t("createDialog.fields.instanceName"),
      t("createDialog.errors.noLoaderVersions", { loader: "Fabric", version: "1.20.1" }),
      t("actionsDialog.title.rename"),
      t("actionsDialog.actions.settings"),
    ], expected[locale]);
  }
});

test("instance settings categories and dynamic installation errors resolve in every locale", async () => {
  const component = readFileSync(new URL("../src/components/instances/InstanceSettingsView.tsx", import.meta.url), "utf8");
  assert.match(component, /useTranslation\("instances"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["General", "Latest stable release", "No compatible Fabric versions exist for Minecraft 1.20.1.", "Fullscreen", "Save changes"],
    es: ["Datos generales", "Última versión estable", "No hay versiones compatibles de Fabric para Minecraft 1.20.1.", "Pantalla completa", "Guardar cambios"],
    de: ["Allgemein", "Neueste stabile Version", "Für Minecraft 1.20.1 sind keine kompatiblen Fabric-Versionen verfügbar.", "Vollbild", "Änderungen speichern"],
    ru: ["Основные", "Последний стабильный выпуск", "Для Minecraft 1.20.1 нет совместимых версий Fabric.", "Полноэкранный режим", "Сохранить изменения"],
    "pt-BR": ["Geral", "Versão estável mais recente", "Não há versões compatíveis do Fabric para o Minecraft 1.20.1.", "Tela cheia", "Salvar alterações"],
  };
  for (const locale of locales) {
    const t = i18n.getFixedT(locale, "instances");
    assert.deepEqual([
      t("settingsView.categories.general"),
      t("settingsView.versionPolicy.latestRelease"),
      t("settingsView.errors.noLoaderVersions", { loader: "Fabric", minecraftVersion: "1.20.1" }),
      t("settingsView.window.fullscreen"),
      t("settingsView.actions.save"),
    ], expected[locale]);
  }
});

test("startup update-check fallback resolves in the selected locale", async () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /i18n\.t\("common:appMessages\.updateCheckFailed"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: "The update check could not be completed. Retry launching Fable Launcher.",
    es: "No se pudo completar la comprobación de actualizaciones. Vuelve a iniciar Fable Launcher para intentarlo de nuevo.",
    de: "Die Update-Suche konnte nicht abgeschlossen werden. Starte Fable Launcher erneut, um es noch einmal zu versuchen.",
    ru: "Не удалось проверить наличие обновлений. Перезапустите Fable Launcher, чтобы повторить попытку.",
    "pt-BR": "Não foi possível concluir a verificação de atualizações. Abra o Fable Launcher novamente para tentar de novo.",
  };
  for (const locale of locales) {
    assert.equal(i18n.getFixedT(locale, "common")("appMessages.updateCheckFailed"), expected[locale]);
  }
});

test("startup screen copy and progress accessibility resolve in every locale", async () => {
  const startup = readFileSync(new URL("../src/components/layout/StartupScreen.tsx", import.meta.url), "utf8");
  assert.match(startup, /useTranslation/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Checking for updates...", "Launcher couldn't start", "Retry", "Copy diagnostics", "Startup progress"],
    es: ["Comprobando actualizaciones...", "El launcher no pudo iniciarse", "Reintentar", "Copiar diagnósticos", "Progreso de inicio"],
    de: ["Nach Updates wird gesucht...", "Launcher konnte nicht gestartet werden", "Erneut versuchen", "Diagnosedaten kopieren", "Startfortschritt"],
    ru: ["Проверка обновлений...", "Не удалось запустить лаунчер", "Повторить", "Копировать диагностику", "Ход запуска"],
    "pt-BR": ["Verificando atualizações...", "Não foi possível iniciar o launcher", "Tentar novamente", "Copiar diagnósticos", "Progresso da inicialização"],
  };
  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "common");
    assert.deepEqual([
      t("startup.checkingUpdates"),
      t("startup.failureTitle"),
      t("startup.retry"),
      t("startup.copyDiagnostics"),
      t("startup.progressAria"),
    ], strings);
  }
});

test("top bar copy resolves through the common catalogue in every supported locale", async () => {
  const topBar = readFileSync(new URL("../src/components/layout/TopBar.tsx", import.meta.url), "utf8");
  assert.match(topBar, /useTranslation/);
  assert.match(topBar, /t\("topBar\.reportBug"\)/);
  assert.match(topBar, /t\("topBar\.noAccount"\)/);

  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const expected = {
    en: ["Report a Bug", "No account"],
    es: ["Informar de un error", "Sin cuenta"],
    de: ["Fehler melden", "Kein Konto"],
    ru: ["Сообщить об ошибке", "Нет аккаунта"],
    "pt-BR": ["Relatar um problema", "Sem conta"],
  };
  for (const [locale, strings] of Object.entries(expected)) {
    const t = i18n.getFixedT(locale, "common");
    assert.deepEqual([t("topBar.reportBug"), t("topBar.noAccount")], strings);
  }
});

test("selected language is always the active locale without system-locale mapping", async () => {
  const detection = await import("../src/i18n/localeDetection.ts");

  assert.equal(detection.resolveLocale(undefined), "en");
  assert.equal(detection.resolveLocale("system"), "en");
  for (const locale of locales) assert.equal(detection.resolveLocale(locale), locale);
});

test("only five native language choices are available", async () => {
  const { LANGUAGE_OPTIONS } = await import("../src/i18n/localeDetection.ts");
  const expectedLanguages = [
    { value: "en", label: "English" },
    { value: "es", label: "Español" },
    { value: "de", label: "Deutsch" },
    { value: "ru", label: "Русский" },
    { value: "pt-BR", label: "Português (Brasil)" },
  ];
  assert.deepEqual(LANGUAGE_OPTIONS, expectedLanguages);
  const expectedNames = Object.fromEntries(expectedLanguages.map(({ value, label }) => [value, label]));
  for (const locale of locales) {
    assert.deepEqual(readCatalogue(locale, "common").languageNames, expectedNames);
    const categories = readCatalogue(locale, "settings").categories;
    assert.equal(categories.Minecraft, "Minecraft");
    assert.ok(categories["Privacy & Security"], `${locale} Privacy & Security category is missing`);
    assert.ok(readCatalogue(locale, "settings").descriptions["Privacy & Security"], `${locale} Privacy & Security description is missing`);
    for (const removedCategory of ["Discord", "Updates", "Advanced"]) {
      assert.equal(categories[removedCategory], undefined, `${locale} still exposes ${removedCategory}`);
    }
  }
});

test("initialization loads every locale and falls back for missing, empty, interpolated, and plural values", async () => {
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");

  for (const locale of locales) {
    for (const namespace of namespaces) {
      assert.ok(i18n.getResourceBundle(locale, namespace), `missing loaded bundle ${locale}/${namespace}`);
    }
  }

  const fallbackOnlyKey = "testFallbackOnly";
  const pluralKey = "testWidget";
  i18n.addResource("en", "common", fallbackOnlyKey, "Hello {{name}}");
  i18n.addResource("en", "common", `${pluralKey}_one`, "{{count}} widget");
  i18n.addResource("en", "common", `${pluralKey}_other`, "{{count}} widgets");
  const spanishCommon = i18n.getFixedT("es", "common");
  const spanishErrors = i18n.getFixedT("es", "errors");
  assert.equal(spanishCommon(fallbackOnlyKey, { name: "Fable" }), "Hello Fable");
  assert.equal(
    spanishErrors("INSTANCE_INSTALL_FAILED", { instanceName: "Skyblock" }),
    "No se pudo instalar la instancia Skyblock.",
  );

  const englishCommon = i18n.getFixedT("en", "common");
  assert.equal(englishCommon(pluralKey, { count: 1 }), "1 widget");
  assert.equal(englishCommon(pluralKey, { count: 2 }), "2 widgets");
});

test("all bundled locales expose the same namespace and key structure as English", () => {
  const englishNamespaces = Object.fromEntries(
    namespaces.map((namespace) => [namespace, readCatalogue("en", namespace)]),
  );

  for (const locale of locales.slice(1)) {
    for (const namespace of namespaces) {
      const englishKeys = flattenKeys(englishNamespaces[namespace]);
      const translatedKeys = flattenKeys(readCatalogue(locale, namespace));
      const pluralKeyInfo = (key) => {
        const match = /_(zero|one|two|few|many|other)$/.exec(key);
        return match ? { base: key.slice(0, -match[0].length), category: match[1] } : undefined;
      };
      const englishBases = new Set(englishKeys.map(pluralKeyInfo).filter(Boolean).map(({ base }) => base));
      const translatedBases = new Set(translatedKeys.map(pluralKeyInfo).filter(Boolean).map(({ base }) => base));

      assert.deepEqual(
        translatedKeys.filter((key) => pluralKeyInfo(key) === undefined),
        englishKeys.filter((key) => pluralKeyInfo(key) === undefined),
        `${locale}/${namespace} non-plural keys must match English`,
      );
      assert.deepEqual([...translatedBases].sort(), [...englishBases].sort(), `${locale}/${namespace} plural bases`);
      for (const base of englishBases) {
        assert.deepEqual(
          translatedKeys.map(pluralKeyInfo).filter((entry) => entry?.base === base).map(({ category }) => category).sort(),
          [...pluralCategories[locale]].sort(),
          `${locale}/${namespace} ${base} plural categories`,
        );
      }
    }
  }
});

test("empty translations fall back to English without copying English placeholders", () => {
  const configurationFile = new URL("src/i18n/configuration.ts", root);
  assert.ok(existsSync(configurationFile), "missing src/i18n/configuration.ts");
  const configuration = readFileSync(configurationFile, "utf8");
  assert.match(configuration, /fallbackLng:\s*["']en["']/);
  assert.match(configuration, /returnEmptyString:\s*false/);

  for (const namespace of namespaces) {
    const english = readCatalogue("en", namespace);
    for (const locale of locales.slice(1)) {
      const translated = readCatalogue(locale, namespace);
      for (const key of flattenKeys(english)) {
        const englishValue = key.split(".").reduce((value, part) => value[part], english);
        const translatedValue = key.split(".").reduce((value, part) => value[part], translated);
        const isNativeLanguageName = namespace === "common" && key.startsWith("languageNames.");
        const isBrandName = namespace === "settings" && key === "categories.Minecraft";
        const isApprovedProductName = namespace === "downloads" && key === "kinds.fabricApi";
        const isPunctuationOnlyTemplate = typeof englishValue === "string"
          && /\{\{[^{}]+\}\}/.test(englishValue)
          && !/[\p{L}\p{N}]/u.test(englishValue.replace(/\{\{[^{}]+\}\}/g, ""));
        if (
          typeof translatedValue === "string"
          && translatedValue.length > 0
          && !isNativeLanguageName
          && !isBrandName
          && !isApprovedProductName
          && !isPunctuationOnlyTemplate
        ) {
          assert.notEqual(
            translatedValue,
            englishValue,
            `${locale}/${namespace}:${key} must not use copied English placeholder text`,
          );
        }
      }
    }
  }
});

test("catalogues preserve interpolation variables and supported plural key pairs", () => {
  const english = readCatalogue("en", "common");
  const variableNames = (value) => [...value.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)]
    .map((match) => match[1])
    .sort();

  for (const locale of locales.slice(1)) {
    const translated = readCatalogue(locale, "common");
    for (const key of flattenKeys(english)) {
      const sourceValue = key.split(".").reduce((value, part) => value[part], english);
      const localeValue = key.split(".").reduce((value, part) => value[part], translated);
      if (typeof sourceValue === "string" && typeof localeValue === "string" && localeValue.length > 0) {
        assert.deepEqual(variableNames(localeValue), variableNames(sourceValue), `${locale}:${key} variables`);
      }
    }
  }

  const commonKeys = flattenKeys(english);
  const pluralPairs = commonKeys.filter((key) => /(?:_one|_other|\.one|\.other)$/.test(key));
  for (const key of pluralPairs) {
    const counterpart = key.replace(/(_one|_other|\.one|\.other)$/, (suffix) => ({
      _one: "_other",
      _other: "_one",
      ".one": ".other",
      ".other": ".one",
    })[suffix]);
    assert.ok(commonKeys.includes(counterpart), `${key} must have its matching plural form`);
  }
});

test("structured errors resolve stable codes with interpolation and keep diagnostics private", async () => {
  const { initializeI18n } = await import("../src/i18n/configuration.ts");
  const { STRUCTURED_ERROR_FALLBACK, translateStructuredError } = await import("../src/i18n/index.ts");

  await initializeI18n("es");

  assert.equal(
    translateStructuredError({
      code: "INSTANCE_INSTALL_FAILED",
      params: { instanceName: "Skyblock" },
      technicalDetail: "token=do-not-display",
    }),
    "No se pudo instalar la instancia Skyblock.",
  );
  assert.equal(
    translateStructuredError({
      code: "INSTANCE_INSTALL_FAILED",
      params: { instanceName: "Skyblock", technicalDetail: "token=do-not-display" },
    }),
    "No se pudo instalar la instancia Skyblock.",
  );
  assert.equal(
    translateStructuredError({ code: "Could not install instance token=do-not-display." }),
    STRUCTURED_ERROR_FALLBACK,
  );
  assert.equal(
    translateStructuredError({ code: "UNKNOWN_INSTALL_ERROR", params: { detail: "token=do-not-display" } }),
    STRUCTURED_ERROR_FALLBACK,
  );
  assert.ok(!translateStructuredError({
    code: "INSTANCE_INSTALL_FAILED",
    params: { instanceName: "Skyblock" },
    technicalDetail: "token=do-not-display",
  }).includes("token=do-not-display"));
});

test("unknown structured errors use the active feature's localized fallback", async () => {
  const { initializeI18n } = await import("../src/i18n/configuration.ts");
  const { translateStructuredError } = await import("../src/i18n/structuredErrors.ts");
  const { i18n } = await import("../src/i18n/configuration.ts");

  await initializeI18n("de");

  assert.equal(
    translateStructuredError({ code: "UNKNOWN_IMPORT_ERROR" }, i18n.getFixedT("de", "instances")("import.errors.importModpack")),
    "Dieses Modpack konnte nicht importiert werden.",
  );
});

test("reference structured errors retain the English source and translated locale values", () => {
  assert.equal(
    readCatalogue("en", "errors").INSTANCE_INSTALL_FAILED,
    "Could not install instance {{instanceName}}.",
  );

  const expected = {
    es: "No se pudo instalar la instancia {{instanceName}}.",
    de: "Instanz {{instanceName}} konnte nicht installiert werden.",
    ru: "Не удалось установить экземпляр {{instanceName}}.",
    "pt-BR": "Não foi possível instalar a instância {{instanceName}}.",
  };
  for (const [locale, message] of Object.entries(expected)) {
    assert.equal(readCatalogue(locale, "errors").INSTANCE_INSTALL_FAILED, message);
  }
});

test("launcher discovery errors have localized messages in every supported locale", () => {
  const codes = [
    "LAUNCHER_PROFILE_DIRECTORY_MISSING",
    "LAUNCHER_PROFILE_DIRECTORY_INACCESSIBLE",
    "LAUNCHER_PROFILES_NOT_FOUND",
    "LAUNCHER_METADATA_INVALID",
    "LAUNCHER_FORMAT_UNSUPPORTED",
    "LAUNCHER_DISCOVERY_FAILED",
  ];

  for (const locale of locales) {
    const catalogue = readCatalogue(locale, "errors");
    for (const code of codes) {
      assert.equal(typeof catalogue[code], "string", `${locale} must translate ${code}`);
      assert.ok(catalogue[code].trim().length > 0, `${locale} must not leave ${code} empty`);
      assert.notEqual(catalogue[code], code, `${locale} must not expose the raw ${code}`);
    }
  }
});
