const { Plugin, Modal, Notice, Setting, PluginSettingTab, SuggestModal, requestUrl, normalizePath, TFile } = require("obsidian");

const API = "https://ariadne-osint.bothost.tech";
const FOLDER = "ARIADNE";
const KIND = { email: "почта", username: "ник", domain: "сайт", ip: "IP", phone: "телефон", wallet: "кошелёк", photo: "фото", geo: "координаты", name: "ФИО" };
const WHY = {
  auth: "Ключ не подошёл. Возьми свой в боте ARIADNE: меню «Ключ».",
  subscribe: "Сначала подпишись на канал ARIADNE в боте.",
  "not found": "Это дело уже удалено с сервера. Пробей цель заново.",
  "bad target": "Не понял, кого искать. Введи ник, почту, телефон, сайт или IP.",
};
const enc = encodeURIComponent;
const OFFLINE = "Нет связи с сервером ARIADNE. Проверь интернет.";

// Only a network failure reads as "no connection"; any other error keeps its own message.
async function net(request) {
  try { return await request } catch (e) { throw new Error(OFFLINE) }
}

function why(status, body) {
  let code = "";
  try { code = JSON.parse(body).error } catch (e) { }
  return WHY[code] || `Сервер ответил ошибкой ${status}. Попробуй ещё раз через минуту.`;
}

module.exports = class Ariadne extends Plugin {
  async onload() {
    this.settings = Object.assign({ key: "" }, await this.loadData());
    this.addRibbonIcon("waypoints", "ARIADNE: пробить цель", () => new ScanModal(this).open());
    this.addCommand({ id: "scan", name: "Пробить цель", callback: () => new ScanModal(this).open() });
    this.addCommand({ id: "cases", name: "Мои дела", callback: () => this.cases() });
    this.addSettingTab(new KeyTab(this));
    const mark = () => this.app.workspace.getLeavesOfType("canvas").forEach(l => this.mark(l.view));
    this.registerEvent(this.app.workspace.on("layout-change", mark));
    this.registerEvent(this.app.workspace.on("file-open", mark));
    this.app.workspace.onLayoutReady(mark);
  }

  // The ARIADNE look applies only to boards ARIADNE made, never to the user's own canvases.
  async mark(view) {
    const f = view && view.file;
    const on = !!f && f.extension === "canvas" && (await this.app.vault.cachedRead(f)).includes("ar-kind");
    view.containerEl.classList.toggle("ariadne-board", on);
  }

  async setKey(key) {
    this.settings.key = key.trim().toUpperCase();
    await this.saveData(this.settings);
  }

  // {ok, name} or {msg}
  async check(key) {
    const r = await net(requestUrl({ url: `${API}/api/auth?key=${enc(key.trim().toUpperCase())}`, throw: false }));
    let j = {};
    try { j = JSON.parse(r.text) } catch (e) { }
    if (r.status === 200 && j.ok) return { ok: true, name: (j.user && (j.user.name || j.user.username)) || "" };
    if (j.verify) return { msg: "Ключ верный, но аккаунт ещё не подтверждён. Подтверди его в боте ARIADNE." };
    if (r.status === 401) return { msg: WHY.auth };
    return { msg: why(r.status, r.text) };
  }

  // Runs the search on the server and streams its finds to onEvent; resolves with the case id once it's done.
  async scan(q, onEvent) {
    const res = await net(fetch(`${API}/api/scan?q=${enc(q)}&deep=1&key=${enc(this.settings.key)}`));
    if (!res.ok) throw new Error(why(res.status, await res.text()));
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "", jid = null;
    for (;;) {
      const { done, value } = await net(reader.read());
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, i).split("\n").find(l => l.startsWith("data: "));
        buf = buf.slice(i + 2);
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.ev === "job") jid = ev.id;
        else if (ev.ev === "error") throw new Error(ev.msg);
        else if (ev.ev === "done") return jid;
        else onEvent(ev);
      }
    }
    throw new Error("Связь с сервером оборвалась. Поиск доделается там сам: открой его позже через «Мои дела».");
  }

  // Downloads the case board into the ARIADNE folder (replacing an older copy) and opens it.
  async board(jid) {
    const r = await net(requestUrl({ url: `${API}/api/report/${enc(jid)}?key=${enc(this.settings.key)}&fmt=canvas`, throw: false }));
    if (r.status !== 200) throw new Error(why(r.status, r.text));
    const head = Object.fromEntries(Object.entries(r.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    let name = "";
    try { name = decodeURIComponent(head["x-note"] || "") } catch (e) { }
    name = name.replace(/[\\/:*?"<>|#^[\]\n]/g, "_").replace(/^[.\s]+/, "").slice(0, 120) || `ariadne_${jid.slice(0, 8)}`;
    const vault = this.app.vault, path = normalizePath(`${FOLDER}/${name}.canvas`);
    if (!vault.getAbstractFileByPath(FOLDER)) await vault.createFolder(FOLDER);
    let file = vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await vault.modify(file, r.text);
    else file = await vault.create(path, r.text);
    await this.app.workspace.getLeaf("tab").openFile(file);
    return file;
  }

  async cases() {
    if (!this.settings.key) return new ScanModal(this).open();
    let r;
    try { r = await net(requestUrl({ url: `${API}/api/history?key=${enc(this.settings.key)}`, throw: false })) }
    catch (e) { return new Notice(e.message) }
    if (r.status !== 200) return new Notice(why(r.status, r.text));
    const items = (JSON.parse(r.text).items || []).filter(it => !it.run);
    if (!items.length) return new Notice("Дел пока нет. Пробей кого-нибудь в боте, на сайте или здесь.");
    new CasesModal(this, items).open();
  }

  async fetchBoard(jid) {
    const wait = new Notice("ARIADNE: собираю доску…", 0);
    try { await this.board(jid); wait.hide(); new Notice("Доска готова") }
    catch (e) { wait.hide(); new Notice(e.message) }
  }
};

class ScanModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.p = plugin;
  }

  onOpen() {
    this.modalEl.addClass("ariadne-modal");
    this.p.settings.key ? this.askTarget() : this.askKey();
  }

  onClose() {
    clearInterval(this.timer);
    this.contentEl.empty();
  }

  head(title) {
    const c = this.contentEl;
    c.empty();
    c.createDiv({ cls: "ar-brand", text: "ARIADNE" });
    c.createEl("h2", { cls: "ar-title", text: title });
    return c;
  }

  askKey(msg = "") {
    const c = this.head("Вставь свой ключ");
    c.createEl("p", { cls: "ar-hint", text: "Его выдаёт бот ARIADNE: открой бота → меню «Ключ» → нажми на ключ, он скопируется. Потом вставь его сюда." });
    const input = c.createEl("input", { cls: "ar-input", type: "text", placeholder: "ARD-XXXXX-XXXXX-XXXXX-XXXXX" });
    const err = c.createEl("p", { cls: "ar-err", text: msg });
    const row = c.createDiv("ar-row");
    const go = row.createEl("button", { cls: "mod-cta", text: "Войти" });
    row.createEl("a", { cls: "ar-link", text: "Открыть бота", href: `${API}/bot` });
    const submit = async () => {
      if (!input.value.trim()) return input.focus();
      go.disabled = true;
      err.setText("Проверяю…");
      try {
        const res = await this.p.check(input.value);
        if (!res.ok) { err.setText(res.msg); go.disabled = false; return }
        await this.p.setKey(input.value);
        new Notice(res.name ? `ARIADNE: привет, ${res.name}!` : "ARIADNE: ключ сохранён");
        this.askTarget();
      } catch (e) {
        err.setText(e.message);
        go.disabled = false;
      }
    };
    go.onclick = submit;
    input.onkeydown = e => { if (e.key === "Enter") submit() };
    input.focus();
  }

  askTarget() {
    const c = this.head("Кого пробиваем?");
    const input = c.createEl("input", { cls: "ar-input", type: "text", placeholder: "Ник, почта, телефон, сайт или IP" });
    const status = c.createEl("p", { cls: "ar-hint", text: "Доска сама появится в папке ARIADNE и откроется." });
    const row = c.createDiv("ar-row");
    const go = row.createEl("button", { cls: "mod-cta", text: "Пробить" });
    const mine = row.createEl("button", { text: "Мои дела" });
    const foot = c.createDiv("ar-foot");
    foot.createSpan({ text: `Ключ ${this.p.settings.key.slice(0, 9)}…  ` });
    foot.createEl("a", { text: "сменить", href: "#" }).onclick = e => { e.preventDefault(); this.askKey() };
    mine.onclick = () => { this.close(); this.p.cases() };
    const submit = async () => {
      const q = input.value.trim();
      if (!q) return input.focus();
      go.disabled = input.disabled = true;
      status.removeClass("ar-err");
      let found = 0, sec = 0;
      const show = () => status.setText(`Ищу… найдено ${found} · ${sec} с`);
      show();
      this.timer = setInterval(() => { sec++; show() }, 1000);
      try {
        const jid = await this.p.scan(q, ev => { if (ev.ev === "node" && ev.type !== "group") { found++; show() } });
        clearInterval(this.timer);
        status.setText("Собираю доску…");
        await this.p.board(jid);
        this.close();
        new Notice(`ARIADNE: доска «${q}» готова`);
      } catch (e) {
        clearInterval(this.timer);
        status.addClass("ar-err");
        status.setText(e.message);
        go.disabled = input.disabled = false;
        if (/Ключ не подошёл/.test(e.message)) this.askKey(e.message);
      }
    };
    go.onclick = submit;
    input.onkeydown = e => { if (e.key === "Enter") submit() };
    input.focus();
  }
}

class CasesModal extends SuggestModal {
  constructor(plugin, items) {
    super(plugin.app);
    this.p = plugin;
    this.items = items;
    this.modalEl.addClass("ariadne-modal");
    this.setPlaceholder("Найти дело…");
    this.emptyStateText = "Ничего не нашлось";
  }

  getSuggestions(q) {
    q = q.toLowerCase();
    return this.items.filter(it => it.value.toLowerCase().includes(q));
  }

  renderSuggestion(it, el) {
    el.addClass("ar-case");
    el.createDiv({ cls: "ar-case-v", text: it.kind === "photo" ? "Поиск по фото" : it.value });
    const facts = it.sum ? ` · находок ${it.sum.facts}` : "";
    el.createDiv({ cls: "ar-case-m", text: `${KIND[it.kind] || it.kind} · ${new Date(it.t * 1000).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}${facts}` });
  }

  onChooseSuggestion(it) {
    this.p.fetchBoard(it.id);
  }
}

class KeyTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.p = plugin;
  }

  display() {
    const c = this.containerEl;
    c.empty();
    new Setting(c)
      .setName("Ключ ARIADNE")
      .setDesc("Бот ARIADNE → меню «Ключ». Нажми на ключ в боте, он скопируется, и вставь сюда.")
      .addText(t => t.setPlaceholder("ARD-XXXXX-XXXXX-XXXXX-XXXXX").setValue(this.p.settings.key).onChange(v => this.p.setKey(v)));
    new Setting(c)
      .setName("Проверить ключ")
      .addButton(b => b.setButtonText("Проверить").onClick(async () => {
        try {
          const res = await this.p.check(this.p.settings.key);
          new Notice(res.ok ? `Ключ работает${res.name ? `: ${res.name}` : ""}` : res.msg);
        } catch (e) { new Notice(e.message) }
      }));
  }
}
