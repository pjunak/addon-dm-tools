import {
  hostLocale,
  type PlannerTranslator,
  plannerTranslator,
  plannerError,
  plannerLabel,
} from "./messages.js";
import {
  stepZoom,
  fittedZoom,
  canvasBounds,
  nativePixel,
  canvasLabels,
  positionsFor,
  type CanvasView,
} from "./planner-viewport.js";
import {
  appendTargetFields,
  coreReferences,
  targetFromForm,
  targetLabel,
  targetLink,
} from "./planner-targets.js";
import { appendNoteAnchors, noteAnchors, type NoteAnchorFilter } from "./planner-note-anchors.js";
import { planningChoices } from "./planner-choices.js";
import {
  actionButton,
  compactAction,
  choiceField,
  choiceValue,
  dependentGroup,
  fieldHelp,
  formChip,
  formSection,
  formText,
  messageBlock,
  scalarText,
  selectField,
  textArea,
  textField,
} from "./planner-fields.js";
import {
  availableParents,
  directChildren,
  localFlows,
  newItem,
  notesDeletedWith,
  parseTags,
  planningIssues,
  scopeTrail,
  validateChange,
  validateItemEdit,
  type DmNote,
  type PlanningConsequence,
  type PlanningDataset,
  type PlanningFlow,
  type PlanningIssue,
  type PlanningItem,
  type PlanningKind,
  type PlanningReference,
} from "./planning-model.js";
import type { CollectionId, DeletionUndo, PlanningSnapshot } from "./planning-repository.js";
import { liveI18n, runtimeFor, type DmToolsRuntime } from "./runtime.js";
import type { ContributionContext } from "./sdk.js";
import { plannerLink, plannerSelection, plannerTarget } from "./dashboard-model.js";
import { LiveRefresh } from "./live-refresh.js";
import { PlannerDrafts } from "./planner-drafts.js";
import { PlannerRecoveryStore, provisionalItem, type PlannerRecovery } from "./planner-recovery.js";
import { recoveryPanel, downloadDrafts } from "./planner-recovery-view.js";
import { mountCanvasSelection, type CanvasSelection } from "./planner-selection.js";
import { mountCanvasConnections } from "./planner-connections.js";
import { planningReader } from "./planning-reader.js";
import { configurePlannerDialog, plannerShortcuts } from "./planner-dialog.js";
import { issuesPanel, repairQuestion, type IssueEditorTab } from "./planner-issues-view.js";

const plannerElementTag = "dm-tools-planner-page";
const cardWidth = 240;
const cardHeight = 132;

export function definePlannerElement(generation?: string): string {
  const tag = generation ? `${plannerElementTag}-${generation}` : plannerElementTag;
  if (customElements.get(tag) !== undefined) return tag;
  class PlannerElement extends HTMLElement {
    readonly #t: PlannerTranslator = (key, parameters) =>
      plannerTranslator(liveI18n(this.#runtime))(key, parameters);
    #controls: ReturnType<DmToolsRuntime["ui"]["enhance"]> | undefined;
    #contribution: ContributionContext | undefined;
    #runtime: DmToolsRuntime | undefined;
    #snapshot: PlanningSnapshot | undefined;
    #scopeId: string | null = null;
    #selectedId: string | undefined;
    #busy = false;
    #message = "";
    #messageKind: "status" | "alert" = "status";
    #targetId: string | undefined;
    #targetPending = false;
    #readRequest: AbortController | undefined;
    #drafts = new PlannerDrafts(() => this.#syncEdits());
    #noteFilters = new Map<string, NoteAnchorFilter>();
    #committedDrafts = new Set<string>();
    #needsReload = false;
    #writing = false;
    #invalidTarget = false;
    #recoveryStore: PlannerRecoveryStore | undefined;
    #recovery: PlannerRecovery | undefined;
    #invalidRecovery: string | undefined;
    #recoveryUnavailable = false;
    #unconfirmedDrafts = new Set<string>();
    #uncertainRecovered = new Set<string>();
    #canvasViews = new Map<string, CanvasView>();
    #fullscreen = false;
    #flowMarkerId = `dm-flow-arrow-${crypto.randomUUID()}`;
    #live: LiveRefresh | undefined;
    #unsubscribe: (() => void) | undefined;
    #pointers = new Set<number>();
    #selection: CanvasSelection = { items: new Set(), flows: new Set(), primary: undefined };
    #editorId: string | undefined;
    #readerId: string | undefined;
    #dialogTab = "details";
    #newItem: PlanningItem | undefined;
    #undoDelete: DeletionUndo | undefined;
    #helpOpen = false;
    #issuesOpen = true;
    #connecting = false;
    #disposeConnection: (() => void) | undefined;
    #wakeLive = (): void => {
      this.#live?.wake();
    };
    #pointerStart = (event: PointerEvent): void => {
      this.#pointers.add(event.pointerId);
    };
    #pointerEnd = (event: PointerEvent): void => {
      this.#pointers.delete(event.pointerId);
      this.#live?.wake();
    };

    #liveSafe(): boolean {
      const focused = this.ownerDocument.activeElement;
      return (
        !this.#needsReload &&
        !this.#newItem &&
        !(this.#readerId && !this.#editorId) &&
        !this.#helpOpen &&
        !this.#connecting &&
        !this.#pointers.size &&
        ![...this.#drafts.entries()].some(([key]) => !this.#committedDrafts.has(key)) &&
        !(focused && this.contains(focused) && focused.matches("input,textarea,select"))
      );
    }
    #liveNotice(): void {
      // Keep the canvas geometry fixed until an active pointer gesture finishes.
      if (this.#pointers.size || this.#connecting) return;
      let notice = this.querySelector<HTMLElement>("[data-live-refresh]");
      if (!this.#live?.pending) {
        notice?.remove();
        return;
      }
      if (!notice) {
        notice = messageBlock(this.ownerDocument, "", "status");
        notice.dataset["liveRefresh"] = "";
        (
          this.querySelector(".dm-planner-dialog-body") ?? this.querySelector(".dm-planner-shell")
        )?.prepend(notice);
      }
      notice.textContent = this.#t(
        "Planning data changed. Reload when ready; your unsaved edits will be retained.",
      );
    }

    set codexContribution(value: ContributionContext) {
      const previous = this.#contribution;
      this.#contribution = value;
      if (!this.isConnected) return;
      if (previous?.addon.generation !== value.addon.generation || !this.#runtime) {
        void this.#connect();
        return;
      }
      try {
        const target = plannerTarget(value.host);
        if (target !== this.#targetId || this.#invalidTarget) {
          this.#invalidTarget = false;
          this.#targetId = target;
          this.#targetPending = true;
          if (!this.#busy && this.#snapshot) {
            this.#applyTarget();
            this.#render();
          }
        }
      } catch (error) {
        this.#invalidLink(error);
      }
      if (hostLocale(previous?.host) !== hostLocale(value.host)) {
        this.#message = "";
        this.#render();
        this.#liveNotice();
      }
    }
    #fullscreenChanged = (): void => {
      this.#fullscreen = this.ownerDocument.fullscreenElement === this;
      this.#render();
      this.querySelector<HTMLButtonElement>("[data-expand-planner]")?.focus();
    };
    connectedCallback(): void {
      this.addEventListener("fullscreenchange", this.#fullscreenChanged);
      this.addEventListener("focusout", this.#wakeLive);
      this.addEventListener("pointerdown", this.#pointerStart, true);
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const)
        this.ownerDocument.addEventListener(type, this.#pointerEnd, true);
      this.classList.add("dm-tools-planner");
      void this.#connect();
    }
    disconnectedCallback(): void {
      // An active generation leaving its route has passed the host's discard guard.
      // Forced generation teardown aborts first; an unopened recovery offer is not a current edit.
      if (
        this.#contribution?.signal.aborted === false &&
        !this.#recovery &&
        this.#invalidRecovery === undefined
      ) {
        try {
          this.#recoveryStore?.clear();
        } catch {
          /* Retain the last readable copy if storage is blocked. */
        }
      }
      this.#controls?.dispose();
      this.#controls = undefined;
      this.#disposeConnection?.();
      this.#disposeConnection = undefined;
      this.removeEventListener("fullscreenchange", this.#fullscreenChanged);
      this.removeEventListener("focusout", this.#wakeLive);
      this.removeEventListener("pointerdown", this.#pointerStart, true);
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const)
        this.ownerDocument.removeEventListener(type, this.#pointerEnd, true);
      this.#pointers.clear();
      this.#unsubscribe?.();
      this.#live?.dispose();
      this.#readRequest?.abort();
      this.#readRequest = undefined;
      this.#runtime = undefined;
      this.#contribution?.edits?.set({ dirty: false, saving: false });
    }

    async #connect(): Promise<void> {
      const contribution = this.#contribution;
      if (contribution === undefined) {
        this.#unavailable(this.#t("The host did not provide a planner generation."));
        return;
      }
      if (contribution.edits === undefined) {
        this.#unavailable(
          this.#t("Update the host to protect unsaved planner edits before using this package."),
        );
        return;
      }
      const runtime = runtimeFor(contribution.addon.generation);
      if (runtime === undefined || runtime.signal.aborted) {
        this.#unavailable(this.#t("This DM Tools generation is no longer active."));
        return;
      }
      try {
        this.#targetId = plannerTarget(contribution.host);
      } catch (error) {
        this.#invalidLink(error);
        return;
      }
      this.#recoveryStore = undefined;
      this.#recovery = undefined;
      this.#invalidRecovery = undefined;
      this.#unconfirmedDrafts.clear();
      this.#uncertainRecovered.clear();
      this.#readRequest?.abort();
      this.#busy = false;
      this.#writing = false;
      this.#invalidTarget = false;
      this.#snapshot = undefined;
      this.#targetPending = true;
      this.#newItem = undefined;
      this.#undoDelete = undefined;
      this.#helpOpen = false;
      this.#drafts.clearAll();
      this.#noteFilters.clear();
      this.#committedDrafts.clear();
      this.#needsReload = false;
      this.#editorId = undefined;
      this.#readerId = undefined;
      this.#unsubscribe?.();
      this.#live?.dispose();
      this.#runtime = runtime;
      this.#controls?.dispose();
      this.#controls = runtime.ui.enhance(this);
      this.#live = new LiveRefresh(
        () => {
          this.#liveNotice();
          return !this.#busy && this.#liveSafe();
        },
        () => void this.#reload(undefined, true),
        () => this.#liveNotice(),
      );
      const stopData = runtime.repository.subscribe(
          () => this.#live?.invalidate(),
          contribution.signal,
        ),
        // Catalogs for a new language arrive after the switch.
        stopTexts = runtime.i18n.onChange(() => this.#render(), { signal: contribution.signal });
      this.#unsubscribe = () => {
        stopData();
        stopTexts();
      };
      this.#recoveryStore = new PlannerRecoveryStore(
        () => this.ownerDocument.defaultView!.sessionStorage,
        contribution.addon.id,
      );
      const recovery = this.#recoveryStore.read();
      this.#recoveryUnavailable = recovery.kind === "unavailable";
      if (recovery.kind === "ready") this.#recovery = recovery.value;
      if (recovery.kind === "invalid") this.#invalidRecovery = recovery.raw;
      // A failed read must not let an empty mount erase an unread recovery copy.
      if (recovery.kind === "unavailable") this.#recoveryStore = undefined;
      await this.#reload(this.#t("Loading story planner…"));
    }

    async #reload(loading?: string, live = false): Promise<void> {
      const runtime = this.#runtime;
      // Only an explicit initial reload may supersede a pending read. Loaded
      // views keep their existing save and refresh exclusion.
      if (runtime === undefined || (this.#busy && (this.#snapshot !== undefined || live))) return;
      const request = new AbortController();
      this.#readRequest?.abort();
      this.#readRequest = request;
      this.#live?.consume();
      let render = !live;
      this.#busy = true;
      if (loading !== undefined) {
        this.#message = loading;
        this.#messageKind = "status";
      }
      if (!live) this.#renderReload();
      try {
        const snapshot = await runtime.repository.load(request.signal);
        if (
          this.#runtime !== runtime ||
          this.#readRequest !== request ||
          request.signal.aborted ||
          !this.isConnected
        )
          return;
        // An edit or drag can start while the automatic HTTP read is in flight.
        if (live && !this.#liveSafe()) {
          this.#live?.invalidate();
          return;
        }
        render = true;
        this.#snapshot = snapshot;
        if (
          this.#newItem &&
          snapshot.items.some((item) => item.id === this.#newItem!.id) &&
          !this.#committedDrafts.has(`new-item:${this.#newItem.id}`)
        ) {
          // A lost creation response is reconciled as a stale edit of the saved
          // record, never retried as another new item or rebased silently.
          this.#drafts.rekey(`new-item:${this.#newItem.id}`, `planning_items:${this.#newItem.id}`);
          this.#newItem = undefined;
        }
        this.#acceptCommittedDrafts();
        this.#needsReload = false;
        if (
          this.#scopeId !== null &&
          !this.#snapshot.items.some((item) => item.id === this.#scopeId)
        )
          this.#scopeId = null;
        if (
          this.#selectedId !== undefined &&
          !this.#snapshot.items.some((item) => item.id === this.#selectedId)
        )
          this.#selectedId = undefined;
        if (!live) this.#message = "";
        if (this.#targetPending) this.#applyTarget();
        else {
          const selected = snapshot.items.find((item) => item.id === this.#selectedId);
          if (selected && selected.parentId !== this.#scopeId) this.#revealItem(selected);
          else if (
            this.#scopeId !== null &&
            snapshot.items.some(
              (item) =>
                item.id === this.#scopeId && item.kind !== "plotline" && item.kind !== "quest",
            )
          )
            this.#applyTarget();
        }
      } catch (error) {
        if (!request.signal.aborted && this.#runtime === runtime) {
          render = true;
          this.#needsReload = true;
          this.#fail(error, this.#t("Could not load planning data."));
        }
      } finally {
        if (
          this.#runtime === runtime &&
          this.#readRequest === request &&
          !request.signal.aborted &&
          this.isConnected
        ) {
          this.#busy = false;
          if (render) this.#renderReload();
          this.#live?.wake();
        }
      }
    }

    #renderReload(): void {
      const focused =
        this.querySelector(".dm-planner-refresh") === this.ownerDocument.activeElement;
      this.#render();
      if (focused)
        this.querySelector<HTMLButtonElement>(".dm-planner-refresh")?.focus({
          preventScroll: true,
        });
    }

    #applyTarget(): void {
      this.#targetPending = false;
      if (!this.#snapshot) return;
      try {
        const selection = plannerSelection(this.#snapshot.items, this.#targetId);
        this.#scopeId = selection.scopeId;
        this.#selectOnly(selection.selectedId);
        this.#editorId = undefined;
        this.#readerId = selection.selectedId;
        this.#dialogTab = "details";
        this.#message = "";
      } catch (error) {
        this.#scopeId = null;
        this.#selectedId = undefined;
        this.#fail(error, this.#t("This planning item no longer exists."));
      }
    }
    #invalidLink(error: unknown): void {
      if (this.#snapshot && this.#runtime) {
        this.#invalidTarget = true;
        this.#fail(error, this.#t("Invalid planner link."));
        this.#render();
        return;
      }
      this.#readRequest?.abort();
      this.#runtime = undefined;
      this.#unavailable(plannerError(error, this.#t, this.#t("Invalid planner link.")));
    }
    #openCanvas(id?: string): void {
      const addonId = this.#contribution?.addon.id;
      if (!addonId || !this.#runtime) return;
      this.#editorId = undefined;
      this.#readerId = undefined;
      this.#runtime.ui.navigate(plannerLink(addonId, id));
    }

    #selectOnly(id?: string): void {
      this.#selectedId = id;
      this.#selection = { items: new Set(id ? [id] : []), flows: new Set(), primary: id };
    }
    #read(id: string): void {
      if (this.#busy) return;
      this.#selectOnly(id);
      this.#editorId = undefined;
      this.#readerId = id;
      this.#render();
    }
    #closeReader(): void {
      if (this.#busy) return;
      this.#readerId = undefined;
      this.#closeEditor();
      this.#live?.wake();
    }
    #edit(id: string, tab = "details"): void {
      if (this.#busy) return;
      if (this.#readerId !== id) this.#readerId = undefined;
      this.#selectOnly(id);
      this.#editorId = id;
      this.#dialogTab = tab;
      this.#render();
      this.#showEditorTab(tab);
    }
    #closeEditor(): void {
      if (this.#busy) return;
      this.#editorId = undefined;
      this.#render();
      (
        this.querySelector<HTMLElement>(".dm-planning-reader h2") ??
        this.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(this.#selectedId ?? "")}"]`) ??
        this.querySelector<HTMLElement>(".dm-planner-viewport")
      )?.focus({ preventScroll: true });
    }
    #cancelCreation(): void {
      if (this.#busy || !this.#newItem) return;
      const key = `new-item:${this.#newItem.id}`;
      this.#newItem = undefined;
      this.#drafts.clear(key);
      this.#syncEdits();
      this.#closeEditor();
    }
    #showHelp(): void {
      if (this.#busy) return;
      this.#helpOpen = true;
      this.#render();
    }
    #closeHelp(): void {
      this.#helpOpen = false;
      this.#render();
      this.querySelector<HTMLElement>("[data-planner-shortcuts]")?.focus();
      this.#live?.wake();
    }

    #render(captureViewport = true): void {
      if (captureViewport) this.#captureViewport();
      this.#disposeConnection?.();
      this.#disposeConnection = undefined;
      this.lang = hostLocale(this.#contribution?.host);
      const oldDialog = this.querySelector<HTMLDialogElement>("dialog"),
        oldBody = oldDialog?.querySelector<HTMLElement>(".dm-planner-dialog-body");
      const dialogScroll = oldDialog?.scrollTop ?? 0,
        bodyScroll = oldBody?.scrollTop ?? 0;
      const wasReader = oldDialog?.classList.contains("dm-planning-reader");
      const readerExpanded = oldDialog?.classList.contains("dm-reader-expanded");
      const focused = this.ownerDocument.activeElement as HTMLInputElement | null;
      const focusName = oldDialog?.contains(focused) ? focused?.getAttribute("name") : undefined;
      const snapshot = this.#snapshot;
      if (snapshot === undefined) {
        this.replaceChildren(
          messageBlock(this.ownerDocument, this.#message, this.#messageKind),
          actionButton(
            this.ownerDocument,
            this.#t("Reload planner"),
            () => void this.#reload(this.#t("Loading story planner…")),
            "dm-planner-refresh",
          ),
        );
        this.#controls?.refresh();
        return;
      }
      const document = this.ownerDocument;
      const root = document.createElement("section");
      root.className = `dm-planner-shell${this.#fullscreen ? " dm-planner-expanded" : ""}`;
      const visibleItems = new Set(
          directChildren(snapshot.items, this.#scopeId).map((item) => item.id),
        ),
        visibleFlows = new Set(localFlows(snapshot, this.#scopeId).map((flow) => flow.id));
      this.#selection.items = new Set(
        [...this.#selection.items].filter((id) => visibleItems.has(id)),
      );
      this.#selection.flows = new Set(
        [...this.#selection.flows].filter((id) => visibleFlows.has(id)),
      );
      if (!this.#selection.items.has(this.#selectedId ?? ""))
        this.#selectedId = [...this.#selection.items][0];
      this.#selection.primary = this.#selectedId;
      if (this.#readerId && !snapshot.items.some((item) => item.id === this.#readerId)) {
        this.#readerId = undefined;
        this.#message = this.#t("This planning item no longer exists.");
        this.#messageKind = "alert";
      }
      if (
        !snapshot.items.some((item) => item.id === this.#editorId) &&
        this.#newItem?.id !== this.#editorId
      )
        this.#editorId = undefined;

      const header = document.createElement("header");
      const heading = document.createElement("div");
      const title = document.createElement("h1");
      title.textContent = this.#t("Story Planner");
      const subtitle = document.createElement("p");
      subtitle.textContent = this.#t(
        "Plan plotlines and quests, each with its own canvas of events and branches.",
      );
      heading.append(title, subtitle);
      header.append(heading, this.#breadcrumbs(document, snapshot));
      root.append(header);
      if (this.#message !== "" && !this.#editorId)
        root.append(messageBlock(document, this.#message, this.#messageKind));
      // Planning changes arrive live; reloading is a recovery step after a failure.
      if (this.#needsReload || (this.#message !== "" && this.#messageKind === "alert")) {
        const refresh = actionButton(
          document,
          this.#t("Reload planner"),
          () => void this.#reload(this.#t("Reloading planning data…")),
        );
        refresh.dataset["viewAction"] = "";
        refresh.className = "dm-planner-refresh";
        header.append(refresh);
      }
      if (this.#recovery || this.#invalidRecovery !== undefined) {
        root.append(this.#recoveryPanel());
        oldDialog?.close();
        this.replaceChildren(root);
        return;
      }
      if (this.#needsReload && !this.#editorId)
        root.append(
          messageBlock(
            document,
            this.#t(
              "Reload the planner before making another change. Your edits are retained; review the saved data before retrying.",
            ),
            "alert",
          ),
        );
      const issues = planningIssues(snapshot);
      if (issues.length)
        root.append(
          issuesPanel(document, snapshot, issues, this.#t, {
            open: this.#issuesOpen,
            toggle: (open) => {
              this.#issuesOpen = open;
            },
            repair: (issue) => void this.#repair(issue),
            edit: (id, tab) => this.#editFromIssue(id, tab),
          }),
        );
      if (!this.#editorId) this.#removedDrafts(document, root, snapshot);
      const workspace = document.createElement("div");
      workspace.className = "dm-planner-workspace";
      workspace.append(this.#atlas(document), this.#canvas(document, snapshot));
      root.append(workspace);
      const dialog = this.#helpOpen
        ? plannerShortcuts(document, () => this.#closeHelp(), this.#t)
        : this.#editorId
          ? this.#editor(document, snapshot)
          : this.#readerId
            ? planningReader(
                document,
                snapshot,
                snapshot.items.find((item) => item.id === this.#readerId)!,
                this.#contribution?.host,
                this.#contribution!.addon.id,
                this.#t,
                {
                  drafted: [...this.#drafts.entries()].some(
                    ([key]) => !this.#committedDrafts.has(key),
                  ),
                  close: () => this.#closeReader(),
                  edit: () => this.#edit(this.#readerId!),
                  reload: () => void this.#reload(),
                },
              )
            : undefined;
      if (dialog) root.append(dialog);
      if (dialog?.classList.contains("dm-planning-reader") && this.#message)
        dialog
          .querySelector(".dm-planner-dialog-body")!
          .prepend(messageBlock(document, this.#message, this.#messageKind));
      if (dialog)
        for (const child of root.children)
          if (child !== dialog) {
            child.setAttribute("inert", "");
            child.setAttribute("aria-hidden", "true");
          }
      oldDialog?.close();
      this.replaceChildren(root);
      this.#liveNotice();
      this.#recoveryNotice();
      const viewport = root.querySelector<HTMLElement>(".dm-planner-viewport")!;
      const view = this.#canvasView();
      viewport.scrollLeft = view.x;
      viewport.scrollTop = view.y;
      root.setAttribute("aria-busy", String(this.#busy));
      for (const control of root.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      >("input,textarea,select")) {
        // A select or radio cannot be read-only, so it is disabled while a reload is needed.
        const choice =
          control.tagName === "SELECT" || (control as HTMLInputElement).type === "radio";
        control.disabled = this.#busy || (this.#needsReload && choice);
        if (!choice)
          (control as HTMLInputElement | HTMLTextAreaElement).readOnly = this.#needsReload;
      }
      for (const button of root.querySelectorAll("button"))
        button.disabled =
          this.#busy ||
          button.hasAttribute("data-unavailable") ||
          (button.type === "submit" &&
            button.form?.hasAttribute("data-recovery-uncertain") === true) ||
          (this.#needsReload && !button.hasAttribute("data-view-action"));
      this.#controls?.refresh();
      if (dialog) {
        if (readerExpanded && dialog.classList.contains("dm-planning-reader"))
          dialog.querySelector<HTMLButtonElement>('[aria-pressed="false"]')?.click();
        dialog.showModal();
        const body = dialog.querySelector<HTMLElement>(".dm-planner-dialog-body")!;
        const sameView = wasReader === dialog.classList.contains("dm-planning-reader");
        dialog.scrollTop = sameView ? dialogScroll : 0;
        body.scrollTop = sameView ? bodyScroll : 0;
        const name = focusName ? CSS.escape(focusName) : undefined;
        const control = name
          ? (dialog.querySelector<HTMLElement>(`input[type="radio"][name="${name}"]:checked`) ??
            dialog.querySelector<HTMLElement>(`[name="${name}"]`))
          : undefined;
        control?.focus({ preventScroll: true });
      }
    }

    #breadcrumbs(document: Document, snapshot: PlanningSnapshot): HTMLElement {
      const nav = document.createElement("nav");
      nav.className = "dm-planner-breadcrumbs";
      nav.setAttribute("aria-label", this.#t("Planner scope"));
      // The scope reads as a trail: Campaign › plotline › quest. The current
      // scope is text; the scopes above it are actions.
      const steps: readonly (readonly [string, string | undefined])[] = [
        [this.#t("Campaign"), undefined],
        ...scopeTrail(snapshot.items, this.#scopeId).map(
          (item): readonly [string, string | undefined] => [item.title, item.id],
        ),
      ];
      steps.forEach(([label, id], index) => {
        if (index > 0) {
          const separator = document.createElement("span");
          separator.className = "dm-planner-trail-separator";
          separator.dataset["uiIcon"] = "chevron-right";
          separator.dataset["uiIconSize"] = "sm";
          separator.setAttribute("aria-hidden", "true");
          separator.textContent = "›";
          nav.append(separator);
        }
        if ((id ?? null) === this.#scopeId) {
          const current = document.createElement("span");
          current.className = "dm-planner-trail-current";
          current.setAttribute("aria-current", "location");
          current.textContent = label;
          nav.append(current);
          return;
        }
        const step = compactAction(document, label, () => this.#openCanvas(id), "quiet");
        step.dataset["viewAction"] = "";
        nav.append(step);
      });
      return nav;
    }

    #atlas(document: Document): HTMLElement {
      const aside = document.createElement("aside");
      aside.className = "dm-planner-atlas";
      const title = document.createElement("h2");
      title.textContent = this.#t("Atlas");
      aside.append(title);
      for (const [kind, label] of [
        ["plotline", this.#t("Plotline")],
        ["quest", this.#t("Quest")],
        ["event", this.#t("Event")],
        ["branch", this.#t("Branch")],
      ] as const) {
        const create = compactAction(document, `+ ${label}`, () => this.#create(kind));
        // A small card outline in the kind's border marks what the action creates.
        const mark = document.createElement("span");
        mark.className = `dm-kind-mark ${kind}`;
        mark.setAttribute("aria-hidden", "true");
        create.prepend(mark);
        aside.append(create);
      }
      if (this.#newItem)
        aside.append(
          compactAction(document, this.#t("Resume new item"), () =>
            this.#create(this.#newItem!.kind),
          ),
        );
      // Each input gets its own instructions; CSS shows the one that fits the device.
      const help = document.createElement("p"),
        touchHelp = document.createElement("p");
      help.className = "dm-planner-help-pointer";
      help.textContent = this.#t(
        "Click to select; Shift-click adds to the selection. Drag empty canvas to select a group. Double-click or Enter to edit. Shift+Enter opens a plotline or quest. Middle-drag or Alt-drag pans.",
      );
      touchHelp.className = "dm-planner-help-touch";
      touchHelp.textContent = this.#t(
        "Tap a card to select it and drag it to move it. Swipe empty canvas to scroll.",
      );
      aside.append(help, touchHelp);
      return aside;
    }

    #canvas(document: Document, snapshot: PlanningSnapshot): HTMLElement {
      const labels = canvasLabels(liveI18n(this.#runtime));
      const region = document.createElement("div");
      region.className = "dm-planner-canvas-region";
      const viewport = document.createElement("div");
      viewport.className = "dm-planner-viewport";
      viewport.tabIndex = 0;
      viewport.setAttribute("aria-label", labels.canvas);
      viewport.dataset["scope"] = this.#scopeId ?? "";
      const stage = document.createElement("div");
      stage.className = "dm-planner-stage";
      stage.dataset["uiSkip"] = "";
      const children = directChildren(snapshot.items, this.#scopeId);
      const positions = positionsFor(snapshot.views, this.#scopeId, children);
      const view = this.#canvasView();
      const zoom = view.zoom;
      const bounds = canvasBounds(positions.values());
      const plotted = new Map(
        [...positions].map(([id, point]) => [
          id,
          { x: point.x - bounds.left, y: point.y - bounds.top },
        ]),
      );
      const width = Math.max(1100, bounds.width + 72),
        height = Math.max(780, bounds.height + 72);
      stage.style.width = `${nativePixel(width * zoom)}px`;
      stage.style.height = `${nativePixel(height * zoom)}px`;
      stage.dataset["zoom"] = String(zoom);
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.classList.add("dm-planner-flows");
      svg.setAttribute("aria-label", this.#t("Story flow"));
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const defs = document.createElementNS(svg.namespaceURI, "defs");
      const marker = document.createElementNS(svg.namespaceURI, "marker");
      marker.id = this.#flowMarkerId;
      marker.setAttribute("viewBox", "0 0 10 8");
      marker.setAttribute("refX", "10");
      marker.setAttribute("refY", "4");
      marker.setAttribute("markerWidth", "8");
      marker.setAttribute("markerHeight", "8");
      marker.setAttribute("orient", "auto");
      const arrow = document.createElementNS(svg.namespaceURI, "polygon");
      arrow.setAttribute("points", "0,0 10,4 0,8");
      arrow.setAttribute("fill", "context-stroke");
      marker.append(arrow);
      defs.append(marker);
      svg.append(defs);
      for (const flow of localFlows(snapshot, this.#scopeId)) {
        const source = plotted.get(flow.sourceId);
        const target = plotted.get(flow.targetId);
        if (source === undefined || target === undefined) continue;
        const path = document.createElementNS(svg.namespaceURI, "path");
        path.setAttribute(
          "d",
          orthogonalPath(
            source.x + cardWidth,
            source.y + cardHeight / 2,
            target.x,
            target.y + cardHeight / 2,
          ),
        );
        path.classList.add(flow.kind);
        path.setAttribute(
          "aria-label",
          flow.label || this.#t("{0} to {1}", { "0": flow.sourceId, "1": flow.targetId }),
        );
        path.setAttribute("marker-end", `url(#${this.#flowMarkerId})`);
        path.setAttribute("data-flow-id", flow.id);
        svg.append(path);
        const hit = document.createElementNS(svg.namespaceURI, "path");
        hit.setAttribute("d", path.getAttribute("d")!);
        hit.classList.add("dm-flow-hit");
        hit.setAttribute("data-select-flow", flow.id);
        hit.setAttribute("role", "button");
        hit.setAttribute("tabindex", "0");
        hit.setAttribute("aria-label", flowDescription(snapshot, flow));
        svg.append(hit);
        if (flow.label !== "") {
          const label = document.createElementNS(svg.namespaceURI, "text");
          label.classList.add("dm-planner-flow-label");
          label.setAttribute("x", String(Math.round((source.x + cardWidth + target.x) / 2)));
          label.setAttribute("y", String(Math.round((source.y + target.y + cardHeight) / 2) - 8));
          label.setAttribute("text-anchor", "middle");
          label.textContent = flow.label;
          svg.append(label);
        }
      }
      stage.append(svg);
      for (const item of children) {
        const point = plotted.get(item.id)!;
        const card = document.createElement("article");
        card.className = `dm-plan-card ${item.kind}`;
        card.setAttribute("role", "button");
        card.setAttribute("aria-label", item.title);
        card.dataset["itemId"] = item.id;
        card.style.left = `${nativePixel(point.x * zoom)}px`;
        card.style.top = `${nativePixel(point.y * zoom)}px`;
        card.style.width = `${nativePixel(cardWidth * zoom)}px`;
        card.style.minHeight = `${nativePixel(cardHeight * zoom)}px`;
        card.style.padding = `${nativePixel(12.8 * zoom)}px`;
        card.style.gap = `${nativePixel(7.2 * zoom)}px`;
        card.tabIndex = 0;
        const kind = document.createElement("span");
        kind.className = "kind";
        kind.textContent = plannerLabel(subtype(item), this.#t);
        const title = document.createElement("h3");
        title.textContent = item.title;
        const summary = document.createElement("p");
        summary.textContent = item.summary || this.#t("Needs details");
        title.style.fontSize = `${nativePixel(Math.max(9, 16 * zoom))}px`;
        summary.style.fontSize = `${nativePixel(Math.max(8, 13.6 * zoom))}px`;
        kind.style.fontSize = `${nativePixel(Math.max(8, 12 * zoom))}px`;
        kind.hidden = zoom < 0.6;
        summary.hidden = zoom < 0.8;
        const port = document.createElement("button");
        port.type = "button";
        port.className = "dm-flow-port";
        port.dataset["flowPort"] = item.id;
        port.setAttribute("aria-label", this.#t("Connect from {0}", { "0": item.title }));
        port.title = this.#t("Click or drag to connect to another card");
        card.append(kind, title, summary, port);
        stage.append(card);
      }
      if (children.length === 0) {
        const empty = messageBlock(
          document,
          this.#t("This canvas is empty. Add a planning item from the Atlas."),
          "status",
        );
        empty.classList.add("empty");
        stage.append(empty);
      }
      const toolbar = document.createElement("div");
      toolbar.className = "dm-planner-canvas-toolbar";
      toolbar.setAttribute("role", "group");
      toolbar.setAttribute("aria-label", labels.controls);
      toolbar.title = labels.help;
      const zoomTo = (
        next: number,
        x = viewport.clientWidth / 2,
        y = viewport.clientHeight / 2,
      ): void => {
        if (this.#busy || next === view.zoom) return;
        this.#captureViewport();
        view.x = ((view.x + x) / view.zoom) * next - x;
        view.y = ((view.y + y) / view.zoom) * next - y;
        view.zoom = next;
        this.#render(false);
      };
      const fit = (): void => {
        if (this.#busy) return;
        const next = fittedZoom(
          bounds.width,
          bounds.height,
          viewport.clientWidth,
          viewport.clientHeight,
        );
        view.zoom = next;
        view.x = Math.max(0, (bounds.width * next - viewport.clientWidth) / 2);
        view.y = Math.max(0, (bounds.height * next - viewport.clientHeight) / 2);
        this.#render(false);
      };
      const focus = (): void => {
        const point = this.#selectedId ? plotted.get(this.#selectedId) : undefined;
        if (!point || this.#busy) return;
        view.x = Math.max(0, (point.x + cardWidth / 2) * zoom - viewport.clientWidth / 2);
        view.y = Math.max(0, (point.y + cardHeight / 2) * zoom - viewport.clientHeight / 2);
        this.#render(false);
      };
      toolbar.append(
        actionButton(document, "−", () => zoomTo(stepZoom(zoom, -1))),
        actionButton(document, `${Math.round(zoom * 100)}%`, () => zoomTo(1)),
        actionButton(document, "+", () => zoomTo(stepZoom(zoom, 1))),
        actionButton(document, labels.fit, fit),
        actionButton(document, labels.focus, focus),
      );
      const buttons = toolbar.querySelectorAll("button");
      buttons[0]!.setAttribute("aria-label", labels.out);
      buttons[1]!.setAttribute("aria-label", labels.reset);
      buttons[2]!.setAttribute("aria-label", labels.in);
      const expand = actionButton(
        document,
        this.#fullscreen ? labels.exit : labels.fullscreen,
        () => {
          if (!this.#busy)
            void (this.#fullscreen ? document.exitFullscreen() : this.requestFullscreen()).catch(
              (error) =>
                this.#invalid(plannerError(error, this.#t, this.#t("Fullscreen is unavailable."))),
            );
        },
      );
      expand.dataset["expandPlanner"] = "";
      expand.setAttribute("aria-pressed", String(this.#fullscreen));
      toolbar.append(expand);
      const read = actionButton(document, this.#t("Read selected"), () => {
        if (this.#selectedId) this.#read(this.#selectedId);
      });
      const updateRead = (): void => {
        const available =
          this.#selection.items.size === 1 &&
          !this.#selection.flows.size &&
          snapshot.items.some((item) => item.id === this.#selectedId);
        read.toggleAttribute("data-unavailable", !available);
        read.disabled = !available || this.#busy;
      };
      // Keep this action in the permanent toolbar so selection cannot move a
      // card between the first and second clicks of a double-click.
      updateRead();
      toolbar.append(read);
      for (const button of toolbar.querySelectorAll("button")) {
        button.classList.add("ui-action");
        button.dataset["viewAction"] = "";
      }
      const help = compactAction(document, this.#t("Keyboard shortcuts"), () => this.#showHelp());
      help.dataset["viewAction"] = "";
      help.dataset["plannerShortcuts"] = "";
      toolbar.append(help);
      const reset = compactAction(
        document,
        this.#t("Reset layout"),
        () => void this.#resetLayout(),
      );
      toolbar.append(reset);
      if (this.#undoDelete)
        toolbar.append(
          compactAction(document, this.#t("Undo last deletion"), () => void this.#undoDeletion()),
        );
      const connection = mountCanvasConnections({
        viewport,
        stage,
        svg,
        zoom,
        t: this.#t,
        available: () => !this.#busy && !this.#needsReload,
        active: (value) => {
          this.#connecting = value;
          if (!value) this.#live?.wake();
        },
        connect: (source, target) => void this.#connectBetween(source, target),
      });
      this.#disposeConnection = connection.dispose;
      mountCanvasSelection({
        viewport,
        stage,
        positions,
        zoom,
        selection: this.#selection,
        available: () => !this.#busy && !this.#needsReload && !this.#connecting,
        change: (selection) => {
          this.#selection = selection;
          this.#selectedId = selection.primary;
          updateRead();
          this.querySelector(".dm-planner-selection")?.replaceWith(
            this.#selectionToolbar(document, snapshot),
          );
        },
        move: (values) => void this.#savePositions(values),
        edit: (id) => this.#edit(id),
        remove: () => void this.#deleteSelection(),
        connect: connection.start,
        undo: () => void this.#undoDeletion(),
        help: () => this.#showHelp(),
        open: (id) => {
          const item = snapshot.items.find((value) => value.id === id);
          if (item?.kind === "plotline" || item?.kind === "quest") this.#openCanvas(id);
          else this.#edit(id);
        },
      });
      viewport.addEventListener(
        "wheel",
        (event) => {
          if (!event.ctrlKey && !event.metaKey) return;
          event.preventDefault();
          const rect = viewport.getBoundingClientRect();
          zoomTo(
            stepZoom(view.zoom, -Math.sign(event.deltaY)),
            event.clientX - rect.left,
            event.clientY - rect.top,
          );
        },
        { passive: false },
      );
      viewport.addEventListener("keydown", (event) => {
        if (
          event.defaultPrevented ||
          event.target !== viewport ||
          this.#busy ||
          this.#connecting ||
          event.altKey ||
          ((event.ctrlKey || event.metaKey) && !event.key.startsWith("Arrow"))
        )
          return;
        if (["+", "=", "-", "0", "f"].includes(event.key)) {
          event.preventDefault();
          if (event.key === "f") fit();
          else zoomTo(event.key === "0" ? 1 : stepZoom(view.zoom, event.key === "-" ? -1 : 1));
          this.querySelector<HTMLElement>(".dm-planner-viewport")?.focus({ preventScroll: true });
        } else if (event.key.startsWith("Arrow")) {
          event.preventDefault();
          const distance = event.shiftKey ? 160 : 48;
          viewport.scrollLeft +=
            event.key === "ArrowRight" ? distance : event.key === "ArrowLeft" ? -distance : 0;
          viewport.scrollTop +=
            event.key === "ArrowDown" ? distance : event.key === "ArrowUp" ? -distance : 0;
        }
      });
      viewport.append(stage);
      region.append(this.#selectionToolbar(document, snapshot), toolbar, viewport);
      return region;
    }

    #canvasView(): CanvasView {
      const key = this.#scopeId ?? "";
      let view = this.#canvasViews.get(key);
      if (!view) {
        view = { zoom: 1, x: 0, y: 0 };
        this.#canvasViews.set(key, view);
      }
      return view;
    }
    #captureViewport(): void {
      const viewport = this.querySelector<HTMLElement>(".dm-planner-viewport");
      if (!viewport) return;
      const view = this.#canvasViews.get(viewport.dataset["scope"]!);
      if (view) {
        view.x = viewport.scrollLeft;
        view.y = viewport.scrollTop;
      }
    }

    #selectionToolbar(document: Document, snapshot: PlanningSnapshot): HTMLElement {
      const toolbar = document.createElement("div");
      toolbar.className = "dm-planner-selection dm-planner-canvas-toolbar";
      toolbar.setAttribute("role", "group");
      toolbar.setAttribute("aria-label", this.#t("Selection actions"));
      const count = this.#selection.items.size + this.#selection.flows.size,
        label = document.createElement("span");
      label.textContent = count
        ? this.#t("{0} selected", { "0": count })
        : this.#t("Select a card or flow");
      toolbar.append(label);
      const item =
        this.#selection.items.size === 1 && !this.#selection.flows.size
          ? snapshot.items.find((value) => value.id === this.#selectedId)
          : undefined;
      if (item) {
        toolbar.append(
          compactAction(document, this.#t("Edit selected"), () => this.#edit(item.id)),
        );
        if (item.kind === "plotline" || item.kind === "quest")
          toolbar.append(
            compactAction(document, this.#t("Enter this canvas"), () => this.#openCanvas(item.id)),
          );
      }
      if (!this.#selection.items.size && this.#selection.flows.size === 1) {
        const flow = snapshot.flows.find((value) => this.#selection.flows.has(value.id));
        if (flow)
          toolbar.append(
            compactAction(document, this.#t("Edit selected flow"), () => {
              this.#edit(flow.sourceId, "links");
              const entry = this.querySelector<HTMLElement>(
                `.dm-planner-flow-entry[data-flow-id="${CSS.escape(flow.id)}"]`,
              );
              const details = entry?.querySelector("details");
              if (details) details.open = true;
              entry?.querySelector<HTMLInputElement>('input[name="label"]')?.focus();
            }),
          );
      }
      if (this.#selection.items.size === 2 && !this.#selection.flows.size)
        toolbar.append(
          compactAction(document, this.#t("Connect selected"), () => {
            const [source, target] = [...this.#selection.items];
            if (!source || !target) return;
            this.#edit(source, "links");
            const select = this.querySelector<HTMLSelectElement>(
              'form[data-create-flow] select[name="targetId"]',
            );
            if (select) {
              select.value = target;
              select.dispatchEvent(new Event("change", { bubbles: true }));
              this.#controls?.refresh();
              (
                select.parentElement?.querySelector<HTMLInputElement>('input[role="combobox"]') ??
                select
              ).focus();
            }
          }),
        );
      if (count)
        toolbar.append(
          compactAction(
            document,
            this.#t("Delete selection"),
            () => void this.#deleteSelection(),
            "danger",
          ),
        );
      return toolbar;
    }

    #editor(document: Document, snapshot: PlanningSnapshot): HTMLDialogElement {
      const t = this.#t;
      const dialog = document.createElement("dialog");
      dialog.className = "dm-planner-dialog dm-planner-inspector dm-planner-editor";
      // Lists to pick from are raised and free text sunken, as in the host's record form.
      dialog.dataset["uiForm"] = "";
      dialog.setAttribute("aria-label", t("Edit planning item"));
      const isNew = this.#newItem?.id === this.#editorId;
      const selected = isNew
        ? this.#newItem!
        : snapshot.items.find((item) => item.id === this.#editorId)!;
      const formId = `${this.#flowMarkerId}-details`;
      const draftKey = isNew ? `new-item:${selected.id}` : `planning_items:${selected.id}`;
      const closeEditor = (): void => {
        if (isNew) this.#cancelCreation();
        else this.#closeEditor();
      };
      const close = actionButton(
        document,
        isNew ? t("Cancel creation") : t("Close editor"),
        closeEditor,
      );
      close.dataset["viewAction"] = "";
      const saveItem = actionButton(document, t("Save item"), () => undefined, "primary");
      saveItem.type = "submit";
      saveItem.title = t("Ctrl+S saves");
      saveItem.setAttribute("form", formId);
      const reload = actionButton(document, t("Reload planner"), () => void this.#reload());
      reload.dataset["viewAction"] = "";

      // The head: title, status chips and save; the section bar; the field legend.
      const head = document.createElement("header");
      head.className = "dm-form-head";
      const heading = document.createElement("div"),
        title = document.createElement("h2"),
        chips = document.createElement("span"),
        headActions = document.createElement("div");
      heading.className = "dm-form-title";
      title.textContent = selected.title;
      chips.className = "dm-form-chips";
      headActions.className = "dm-form-head-actions";
      headActions.append(saveItem, reload, close);
      heading.append(title, chips, headActions);
      const nav = document.createElement("nav");
      nav.className = "dm-form-nav";
      nav.setAttribute("aria-label", t("Sections"));
      const legend = document.createElement("p");
      legend.className = "dm-form-legend";
      for (const text of [
        t("▾ pick from a list"),
        t("type freely"),
        t("↳ shown because of the choice above"),
      ]) {
        const entry = document.createElement("span");
        entry.textContent = text;
        legend.append(entry);
      }
      const pencil = document.createElement("span");
      pencil.dataset["uiIcon"] = "edit";
      pencil.setAttribute("aria-hidden", "true");
      legend.children[1]?.prepend(pencil, " ");
      head.append(heading, nav, legend);
      dialog.append(head);
      configurePlannerDialog(dialog, closeEditor);

      const body = document.createElement("div");
      body.className = "dm-planner-dialog-body";
      dialog.append(body);
      if (this.#message) body.append(messageBlock(document, this.#message, this.#messageKind));
      if (this.#needsReload)
        body.append(
          messageBlock(
            document,
            t(
              "Reload the planner before making another change. Your edits are retained; review the saved data before retrying.",
            ),
            "alert",
          ),
        );
      this.#removedDrafts(document, body, snapshot);

      // The item's own fields: sections, with Settings beside them on wide dialogs.
      const layout = document.createElement("div");
      layout.className = "dm-form";
      body.append(layout);
      const form = document.createElement("form");
      form.className = "dm-form-details";
      form.id = formId;
      form.setAttribute("aria-label", t("Planning item details"));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.#saveItem(selected, form);
      });
      const details = (id: string, label: string, ...children: HTMLElement[]): HTMLElement => {
        const section = formSection(document, id, label, ...children);
        section.dataset["editorTab"] = "details";
        return section;
      };
      const settings = document.createElement("section");
      settings.className = "dm-form-settings";
      settings.dataset["editorTab"] = "details";
      const settingsTitle = document.createElement("h3");
      settingsTitle.textContent = t("Settings");
      settingsTitle.id = `${this.#flowMarkerId}-settings`;
      settings.setAttribute("aria-labelledby", settingsTitle.id);
      settings.append(settingsTitle);
      const refreshStructure = appendItemStructure(
        document,
        settings,
        selected,
        snapshot.items,
        t,
        !isNew,
      );
      settings.append(
        // Up to 40 tags of 60 characters, comma separated.
        textField(
          document,
          t("Tags"),
          "tags",
          selected.tags.join(", "),
          2440,
          t("Separate tags with commas."),
        ),
      );
      const side = document.createElement("aside");
      side.className = "dm-form-side";
      side.append(settings);
      const actions = document.createElement("div");
      actions.className = "dm-form-actions";
      form.append(
        details(
          "basics",
          t("Basics"),
          textField(document, t("Title"), "title", selected.title, 160),
          textArea(document, t("Summary"), "summary", selected.summary, 3, 2000),
        ),
        details(
          "story",
          t("Story"),
          textArea(document, t("Objective"), "objective", selected.objective, 3, 10000),
          textArea(document, t("Body"), "body", selected.body, 7, 80000),
        ),
        details(
          "table",
          t("Setup and resolution"),
          textArea(document, t("Setup"), "setup", selected.setup, 5, 30000),
          textArea(document, t("Resolution"), "resolution", selected.resolution, 5, 30000),
        ),
        side,
        actions,
      );
      layout.append(form);
      this.#bindDraft(
        form,
        draftKey,
        isNew ? 0 : snapshot.revisions.get(`planning_items:${selected.id}`),
        actions,
      );
      refreshStructure();
      if (!isNew) {
        actions.prepend(
          actionButton(
            document,
            t("Delete item and subtree"),
            () => void this.#delete(selected),
            "danger",
          ),
        );
        if (selected.kind === "plotline" || selected.kind === "quest")
          actions.append(
            actionButton(document, t("Enter this canvas"), () => this.#openCanvas(selected.id)),
          );
      }
      const save = actionButton(document, t("Save details"), () => undefined, "primary");
      save.type = "submit";
      actions.append(save);

      // Links and notes belong to a saved item; a new one says why they wait.
      const links = formSection(document, "links", t("Links"));
      links.dataset["editorTab"] = "links";
      const notes = formSection(document, "notes", t("Notes"));
      notes.dataset["editorTab"] = "notes";
      if (isNew) {
        unavailableSection(
          document,
          links,
          t("Save the item first to add story flow, references and consequences."),
        );
        unavailableSection(document, notes, t("Save the item first to add DM notes."));
      } else {
        links.append(
          this.#flowEditor(document, snapshot, selected),
          this.#annotations(document, snapshot, selected),
        );
        notes.append(this.#notes(document, snapshot, selected));
      }
      layout.append(links, notes);

      for (const section of layout.querySelectorAll<HTMLElement>("[data-form-section]")) {
        const label = section.querySelector(":scope > h3")?.textContent ?? "";
        // Buttons, not links: the page's address belongs to the host.
        const button = compactAction(document, label, () => showFormSection(section), "quiet");
        button.dataset["viewAction"] = "";
        nav.append(button);
      }
      const paintChips = (): void => {
        const kind = (choiceValue(form, "kind") || selected.kind) as PlanningKind;
        chips.replaceChildren(
          formChip(document, kindLabel(kind, t)),
          ...(isNew
            ? [formChip(document, t("Not saved yet"), "accent")]
            : this.#drafts.has(draftKey) && !this.#committedDrafts.has(draftKey)
              ? [formChip(document, t("Unsaved changes"), "accent")]
              : []),
        );
      };
      paintChips();
      form.addEventListener("input", paintChips);
      form.addEventListener("change", paintChips);
      dialog.addEventListener("focusin", (event) => {
        const tab =
          event.target instanceof Element
            ? event.target.closest<HTMLElement>("[data-editor-tab]")?.dataset["editorTab"]
            : undefined;
        if (tab) this.#dialogTab = tab;
      });
      // Ctrl+S (Cmd+S) saves the form being edited, or else the item's details.
      dialog.addEventListener("keydown", (event) => {
        if (event.key.toLowerCase() !== "s" || !(event.ctrlKey || event.metaKey) || event.altKey)
          return;
        event.preventDefault();
        const current = event.target instanceof Element ? event.target.closest("form") : null;
        (current && dialog.contains(current) ? current : form).requestSubmit();
      });
      return dialog;
    }

    /** Brings an editor tab (details, links or notes) into view, as issues and recovery ask. */
    #showEditorTab(tab: string): void {
      const dialog = this.querySelector<HTMLDialogElement>("dialog.dm-planner-editor");
      if (!dialog) return;
      if (tab === "details") {
        dialog.querySelector<HTMLElement>('input[name="title"]')?.focus();
        return;
      }
      const section = dialog.querySelector<HTMLElement>(
        `[data-form-section][data-editor-tab="${CSS.escape(tab)}"]`,
      );
      if (section) showFormSection(section, false);
    }

    #flowEditor(
      document: Document,
      snapshot: PlanningSnapshot,
      selected: PlanningItem,
    ): HTMLElement {
      const section = document.createElement("div");
      section.className = "dm-form-subsection";
      const title = document.createElement("h4");
      title.textContent = this.#t("Story flow");
      const siblings = planningChoices(
        directChildren(snapshot.items, this.#scopeId).filter((item) => item.id !== selected.id),
      );
      const form = document.createElement("form");
      form.dataset["createFlow"] = "";
      form.setAttribute("aria-label", this.#t("Create story flow"));
      form.append(
        selectField(document, this.#t("Flow target"), "targetId", "", [
          ["", this.#t("Connect to sibling…")],
          ...siblings.map(({ id, label }) => [id, label] as const),
        ]),
        selectField(
          document,
          this.#t("Flow type"),
          "kind",
          selected.kind === "branch" ? "option" : "continues",
          flowKindOptions(selected, this.#t),
        ),
        textField(document, this.#t("Flow label"), "label", "", 200),
      );
      const create = actionButton(document, this.#t("Create flow"), () => undefined, "primary");
      create.type = "submit";
      form.append(create);
      this.#bindDraft(form, `new-flow:${selected.id}`, 0);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.#createFlow(selected, form);
      });
      section.append(title, form);
      const attached = localFlows(snapshot, this.#scopeId).filter(
        (flow) => flow.sourceId === selected.id || flow.targetId === selected.id,
      );
      for (const flow of attached) {
        const peerId = flow.sourceId === selected.id ? flow.targetId : flow.sourceId;
        const peer = snapshot.items.find((item) => item.id === peerId);
        const row = document.createElement("div");
        row.className = "dm-planner-record-row";
        const description = document.createElement("span");
        description.textContent = `${flow.sourceId === selected.id ? this.#t("To") : this.#t("From")} ${peer?.title ?? peerId}${flow.label === "" ? "" : `: ${flow.label}`}`;
        const entry = document.createElement("article");
        entry.className = "dm-planner-flow-entry";
        entry.dataset["flowId"] = flow.id;
        row.append(
          description,
          actionButton(
            document,
            this.#t("Remove flow"),
            () => void this.#deleteFlow(flow, selected.id),
            "danger",
          ),
        );
        entry.append(row);
        const editor = document.createElement("details");
        const editLabel = document.createElement("summary");
        editLabel.textContent = this.#t("Edit flow");
        editor.append(editLabel);
        editor.open = this.#drafts.has(`planning_flow_links:${flow.id}`);
        const editForm = document.createElement("form");
        editForm.setAttribute("aria-label", this.#t("Edit story flow"));
        const source = snapshot.items.find((item) => item.id === flow.sourceId)!;
        editForm.append(
          selectField(
            document,
            this.#t("Flow type"),
            "kind",
            flow.kind,
            flowKindOptions(source, this.#t),
          ),
          textField(document, this.#t("Flow label"), "label", flow.label, 200),
        );
        const save = actionButton(document, this.#t("Save flow"), () => undefined, "primary");
        save.type = "submit";
        editForm.append(save);
        this.#bindDraft(
          editForm,
          `planning_flow_links:${flow.id}`,
          snapshot.revisions.get(`planning_flow_links:${flow.id}`),
        );
        editForm.addEventListener("submit", (event) => {
          event.preventDefault();
          void this.#saveFlow(flow, editForm, selected.id);
        });
        editor.append(editForm);
        entry.append(editor);
        section.append(entry);
      }
      return section;
    }

    #annotations(
      document: Document,
      snapshot: PlanningSnapshot,
      selected: PlanningItem,
    ): HTMLElement {
      const section = document.createElement("div");
      section.className = "dm-form-subsection";
      const title = document.createElement("h4");
      title.textContent = this.#t("Planning annotations");
      section.append(title);
      const core = coreReferences(this.#contribution?.host);
      const create = document.createElement("details");
      const createLabel = document.createElement("summary");
      createLabel.textContent = this.#t("Add reference");
      create.append(createLabel);
      create.open = this.#drafts.has(`new-reference:${selected.id}`);
      const createForm = document.createElement("form");
      createForm.setAttribute("aria-label", this.#t("Create reference"));
      const refreshNewTarget = appendTargetFields(
        document,
        createForm,
        undefined,
        snapshot.items,
        core,
        undefined,
        this.#t,
      );
      createForm.append(textField(document, this.#t("Reference name (optional)"), "name", "", 200));
      const add = actionButton(document, this.#t("Add reference"), () => undefined, "primary");
      add.type = "submit";
      createForm.append(add);
      this.#bindDraft(createForm, `new-reference:${selected.id}`, 0);
      refreshNewTarget();
      createForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.#addReference(selected, createForm);
      });
      create.append(createForm);
      section.append(create);
      for (const reference of snapshot.references.filter((entry) => entry.itemId === selected.id)) {
        const form = document.createElement("form");
        form.className = "dm-planner-annotation";
        form.dataset["referenceId"] = reference.id;
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          void this.#saveReference(reference, form, selected.id);
        });
        form.append(
          targetLink(
            document,
            reference.target,
            snapshot.items,
            core,
            this.#contribution!.addon.id,
            this.#t,
          ),
        );
        const refreshTarget = appendTargetFields(
          document,
          form,
          reference.target,
          snapshot.items,
          core,
          undefined,
          this.#t,
        );
        const relation = selectField(
          document,
          this.#t("Relation"),
          "relation",
          reference.relation,
          [
            ["related", this.#t("Related")],
            ["involves", this.#t("Involves")],
            ["features", this.#t("Features")],
            ["located-at", this.#t("Located at")],
            ["opposes", this.#t("Opposes")],
            ["supports", this.#t("Supports")],
            ["reveals", this.#t("Reveals")],
            ["requires", this.#t("Requires")],
            ["rewards", this.#t("Rewards")],
          ],
        );
        const quantity = textField(
          document,
          this.#t("Quantity"),
          "quantity",
          String(reference.quantity),
        );
        const input = quantity.querySelector("input")!;
        input.type = "number";
        input.min = "1";
        input.max = "1000";
        input.step = "1";
        input.required = true;
        form.append(
          textField(document, this.#t("Reference"), "name", reference.name, 200),
          relation,
          quantity,
          textArea(document, this.#t("Notes"), "notes", reference.notes, 2, 2000),
        );
        const save = actionButton(document, this.#t("Save reference"), () => undefined, "primary");
        save.type = "submit";
        form.append(
          save,
          actionButton(
            document,
            this.#t("Delete reference"),
            () =>
              void this.#deleteRecord(
                "planning_references",
                reference.id,
                this.#t("Delete the reference {0}?", { "0": reference.name }),
                this.#t("Reference deleted."),
                selected.id,
              ),
            "danger",
          ),
        );
        section.append(form);
        this.#bindDraft(
          form,
          `planning_references:${reference.id}`,
          snapshot.revisions.get(`planning_references:${reference.id}`),
        );
        refreshTarget();
      }
      section.append(
        actionButton(
          document,
          this.#t("Add consequence"),
          () => void this.#addConsequence(selected),
        ),
      );
      const attachedFlows = snapshot.flows.filter(
        (flow) => flow.sourceId === selected.id || flow.targetId === selected.id,
      );
      const anchorOptions: [string, string][] = [
        [`item:${selected.id}`, this.#t("Whole item")],
        ...attachedFlows.map(
          (flow) => [`flow:${flow.id}`, flowDescription(snapshot, flow)] as [string, string],
        ),
      ];
      for (const consequence of snapshot.consequences.filter((entry) =>
        entry.anchor["scope"] === "item"
          ? entry.anchor["itemId"] === selected.id
          : attachedFlows.some((flow) => flow.id === entry.anchor["flowId"]),
      )) {
        const form = document.createElement("form");
        form.className = "dm-planner-annotation";
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          void this.#saveConsequence(consequence, form, selected.id);
        });
        form.dataset["consequenceId"] = consequence.id;
        const anchorKey =
          consequence.anchor["scope"] === "item"
            ? `item:${scalarText(consequence.anchor["itemId"])}`
            : `flow:${scalarText(consequence.anchor["flowId"])}`;
        form.append(
          selectField(
            document,
            this.#t("Consequence applies to"),
            "anchor",
            anchorKey,
            anchorOptions,
          ),
        );
        form.append(
          textField(document, this.#t("Consequence"), "title", consequence.title, 200),
          selectField(document, this.#t("Kind"), "kind", consequence.kind, [
            ["world", this.#t("World")],
            ["reward", this.#t("Reward")],
            ["information", this.#t("Information")],
            ["complication", this.#t("Complication")],
          ]),
          textArea(document, this.#t("Details"), "body", consequence.body, 3, 10000),
        );
        const save = actionButton(
          document,
          this.#t("Save consequence"),
          () => undefined,
          "primary",
        );
        save.type = "submit";
        form.append(
          save,
          actionButton(
            document,
            this.#t("Delete consequence"),
            () =>
              void this.#deleteRecord(
                "planning_consequences",
                consequence.id,
                this.#t("Delete the consequence {0}?", { "0": consequence.title }),
                this.#t("Consequence deleted."),
                selected.id,
              ),
            "danger",
          ),
        );
        section.append(form);
        const refreshTarget = appendTargetFields(
          document,
          form,
          consequence.target,
          snapshot.items,
          core,
          true,
          this.#t,
        );
        form.append(...form.querySelectorAll("button"));
        this.#bindDraft(
          form,
          `planning_consequences:${consequence.id}`,
          snapshot.revisions.get(`planning_consequences:${consequence.id}`),
        );
        refreshTarget();
      }
      return section;
    }
    #notes(document: Document, snapshot: PlanningSnapshot, selected: PlanningItem): HTMLElement {
      const section = document.createElement("div");
      section.className = "dm-form-stack";
      section.append(
        actionButton(document, this.#t("Add DM note"), () => void this.#addNote(selected)),
      );
      for (const note of snapshot.notes.filter(
        (entry) => entry.anchorIds.length === 0 || entry.anchorIds.includes(selected.id),
      )) {
        const form = document.createElement("form");
        form.className = "dm-planner-annotation";
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          void this.#saveNote(note, form, selected.id);
        });
        form.append(
          textField(document, this.#t("DM note"), "title", note.title, 200),
          textArea(document, this.#t("Private details"), "body", note.body, 4, 30000),
        );
        const save = actionButton(document, this.#t("Save note"), () => undefined, "primary");
        save.type = "submit";
        form.append(
          save,
          actionButton(
            document,
            this.#t("Delete note"),
            () =>
              void this.#deleteRecord(
                "dm_notes",
                note.id,
                this.#t("Delete the DM note {0} and its private details?", { "0": note.title }),
                this.#t("DM note deleted."),
                selected.id,
              ),
            "danger",
          ),
        );
        section.append(form);
        form.dataset["noteId"] = note.id;
        if (note.anchorIds.length === 0)
          form.prepend(
            messageBlock(
              document,
              this.#t("Unanchored note — link it to a planning item below."),
              "status",
            ),
          );
        const filter = this.#noteFilters.get(note.id) ?? { query: "" };
        this.#noteFilters.set(note.id, filter);
        const refreshAnchors = appendNoteAnchors(
          document,
          form,
          note.anchorIds,
          snapshot.items,
          this.#t,
          filter,
        );
        form.append(...form.querySelectorAll("button"));
        this.#bindDraft(form, `dm_notes:${note.id}`, snapshot.revisions.get(`dm_notes:${note.id}`));
        refreshAnchors();
      }
      return section;
    }

    #create(kind: PlanningKind): void {
      if (this.#busy || this.#needsReload) return;
      this.#readerId = undefined;
      this.#newItem ??= newItem(kind, this.#scopeId, undefined, this.#t);
      this.#editorId = this.#newItem.id;
      this.#dialogTab = "details";
      this.#message = "";
      this.#syncEdits();
      this.#render();
      this.querySelector<HTMLInputElement>('dialog input[name="title"]')?.focus();
    }
    async #saveItem(item: PlanningItem, form: HTMLFormElement): Promise<void> {
      const snapshot = this.#snapshot;
      if (!snapshot) return;
      const data = new FormData(form);
      const text = (name: string): string => formText(data, name).trim();
      const tags = parseTags(text("tags"));
      if (tags.length > 40 || tags.some((tag) => tag.length > 60)) {
        this.#invalid(this.#t("Use up to 40 tags, with at most 60 characters each."));
        return;
      }
      const { eventType, branchType, ...common } = item;
      const kind = text("kind") as PlanningKind;
      const next: PlanningItem = {
        ...common,
        kind,
        parentId: text("parentId") || null,
        title: text("title"),
        summary: text("summary"),
        objective: text("objective"),
        body: text("body"),
        setup: text("setup"),
        resolution: text("resolution"),
        tags,
        updatedAt: Date.now(),
        ...(kind === "event"
          ? {
              eventType: (text("eventType") || eventType || "story") as NonNullable<
                PlanningItem["eventType"]
              >,
            }
          : {}),
        ...(kind === "branch"
          ? {
              branchType: (text("branchType") || branchType || "decision") as NonNullable<
                PlanningItem["branchType"]
              >,
            }
          : {}),
      };
      if (next.title === "") {
        this.#message = this.#t("A title is required.");
        this.#messageKind = "alert";
        this.#render();
        return;
      }
      const isNew = item.id === this.#newItem?.id;
      const issues = isNew
        ? validateChange(snapshot, { ...snapshot, items: [...snapshot.items, next] }, this.#t)
        : validateItemEdit(snapshot, next, this.#t);
      if (issues.length) {
        this.#invalid(issues[0]!);
        return;
      }
      const revision = this.#drafts.revision(form);
      if (revision === undefined) return;
      const saved = await this.#mutate(
        async (runtime, snapshot) =>
          isNew
            ? runtime.repository.createItem(snapshot, next)
            : runtime.repository.saveItem(snapshot, next, revision),
        this.#t("Details saved."),
        item.id,
        isNew ? `new-item:${item.id}` : `planning_items:${item.id}`,
      );
      const current = saved
        ? this.#snapshot?.items.find((value) => value.id === item.id)
        : undefined;
      if (current && (isNew || item.parentId !== current.parentId || item.kind !== current.kind))
        this.#revealItem(current);
    }

    #revealItem(item: PlanningItem): void {
      const editor = this.#editorId;
      this.#scopeId = item.parentId;
      this.#selectOnly(item.id);
      this.#targetId =
        item.kind === "event" || item.kind === "branch" ? item.id : (item.parentId ?? undefined);
      this.#targetPending = false;
      this.#invalidTarget = false;
      this.#openCanvas(this.#targetId);
      this.#editorId = editor;
      this.#render();
    }
    async #createFlow(source: PlanningItem, form: HTMLFormElement): Promise<void> {
      const snapshot = this.#snapshot;
      if (snapshot === undefined) return;
      const data = new FormData(form);
      const targetId = formText(data, "targetId");
      if (!targetId) {
        this.#invalid(this.#t("Choose a sibling to connect."));
        return;
      }
      const flow: PlanningFlow = {
        id: `flow-${crypto.randomUUID()}`,
        schemaVersion: 3,
        sourceId: source.id,
        targetId,
        kind: formText(data, "kind") as PlanningFlow["kind"],
        label: formText(data, "label").trim(),
        updatedAt: Date.now(),
      };
      const candidate: PlanningDataset = { ...snapshot, flows: [...snapshot.flows, flow] };
      const issues = validateChange(snapshot, candidate, this.#t);
      if (issues.length > 0) {
        this.#message = issues[0] as string;
        this.#messageKind = "alert";
        this.#render();
        return;
      }
      await this.#mutate(
        async (runtime, snapshot) =>
          runtime.repository.put(snapshot, "planning_flow_links", flow, 0),
        this.#t("Flow created."),
        source.id,
        `new-flow:${source.id}`,
      );
    }
    async #connectBetween(sourceId: string, targetId: string): Promise<void> {
      const snapshot = this.#snapshot,
        source = snapshot?.items.find((item) => item.id === sourceId);
      if (!snapshot || !source) return;
      const flow: PlanningFlow = {
        id: `flow-${crypto.randomUUID()}`,
        schemaVersion: 3,
        sourceId,
        targetId,
        kind: source.kind === "branch" ? "option" : "continues",
        label: "",
        updatedAt: Date.now(),
      };
      const issues = validateChange(
        snapshot,
        { ...snapshot, flows: [...snapshot.flows, flow] },
        this.#t,
      );
      if (issues.length) {
        this.#invalid(issues[0]!);
        return;
      }
      await this.#mutate(
        (runtime, current) => runtime.repository.put(current, "planning_flow_links", flow, 0),
        this.#t("Flow created."),
        sourceId,
      );
    }
    async #saveFlow(flow: PlanningFlow, form: HTMLFormElement, selectedId: string): Promise<void> {
      const snapshot = this.#snapshot;
      const revision = this.#drafts.revision(form);
      if (!snapshot || revision === undefined) return;
      const data = new FormData(form);
      const next: PlanningFlow = {
        ...flow,
        kind: formText(data, "kind") as PlanningFlow["kind"],
        label: formText(data, "label").trim(),
        updatedAt: Date.now(),
      };
      const issues = validateChange(
        snapshot,
        {
          ...snapshot,
          flows: snapshot.flows.map((value) => (value.id === flow.id ? next : value)),
        },
        this.#t,
      );
      if (issues.length) {
        this.#invalid(issues[0]!);
        return;
      }
      await this.#mutate(
        (runtime, snapshot) =>
          runtime.repository.put(snapshot, "planning_flow_links", next, revision),
        this.#t("Flow saved."),
        selectedId,
        `planning_flow_links:${flow.id}`,
      );
    }
    async #deleteFlow(flow: PlanningFlow, selectedId: string): Promise<void> {
      const snapshot = this.#snapshot;
      if (!snapshot) return;
      const consequences = snapshot.consequences.filter(
        (entry) => entry.anchor["scope"] === "flow" && entry.anchor["flowId"] === flow.id,
      );
      if (
        consequences.length &&
        !confirm(
          this.#t("Remove this flow and its {0} attached consequences?", {
            "0": consequences.length,
          }),
        )
      )
        return;
      await this.#mutate(
        async (runtime) => {
          this.#undoDelete = await runtime.repository.deleteFlow(snapshot, flow.id);
        },
        this.#t("Flow removed."),
        selectedId,
        `planning_flow_links:${flow.id}`,
      );
    }
    async #savePositions(positions: Record<string, { x: number; y: number }>): Promise<void> {
      const snapshot = this.#snapshot;
      if (snapshot === undefined) return;
      await this.#mutate(
        (runtime) => runtime.repository.savePositions(snapshot, this.#scopeId, positions),
        this.#t("Position saved."),
        this.#selectedId,
      );
      this.querySelector<HTMLElement>(".dm-planner-viewport")?.focus({ preventScroll: true });
    }
    async #deleteSelection(): Promise<void> {
      const snapshot = this.#snapshot,
        items = [...this.#selection.items],
        flows = [...this.#selection.flows];
      if (!snapshot || this.#busy || this.#needsReload || (!items.length && !flows.length)) return;
      if (
        !confirm(
          this.#withNoteLoss(
            this.#t(
              "Delete {0} selected items and {1} selected flows, including subtrees and attached annotations? Shared notes keep their other links. Surviving consequences keep their text and lose links to deleted items.",
              { "0": items.length, "1": flows.length },
            ),
            notesDeletedWith(snapshot, items),
          ),
        )
      )
        return;
      await this.#mutate(async (runtime) => {
        this.#undoDelete = await runtime.repository.deleteSelection(snapshot, items, flows);
      }, this.#t("Selection deleted."));
    }
    async #delete(item: PlanningItem): Promise<void> {
      const snapshot = this.#snapshot;
      if (
        snapshot === undefined ||
        !confirm(
          this.#withNoteLoss(
            this.#t(
              "Delete {0} and its subtree, attached flows and consequences, and incoming planning references? Shared notes will keep their other links. Surviving consequences keep their text and lose links to deleted items.",
              { "0": item.title },
            ),
            notesDeletedWith(snapshot, [item.id]),
          ),
        )
      )
        return;
      await this.#mutate(async (runtime) => {
        this.#undoDelete = await runtime.repository.deleteSubtree(snapshot, item.id);
      }, this.#t("Planning subtree deleted."));
    }
    #withNoteLoss(question: string, notes: number): string {
      return notes === 0
        ? question
        : `${question} ${this.#t("{0} DM notes linked only to these items will be deleted too.", { "0": notes })}`;
    }
    async #undoDeletion(): Promise<void> {
      const undo = this.#undoDelete;
      if (!undo) return;
      await this.#mutate(async (runtime, snapshot) => {
        await runtime.repository.undoDeletion(snapshot, undo);
        this.#undoDelete = undefined;
      }, this.#t("Deletion undone."));
    }
    async #resetLayout(): Promise<void> {
      if (
        this.#busy ||
        this.#needsReload ||
        !confirm(
          this.#t(
            "Reset the positions on this canvas? Items, links and other canvases will stay unchanged.",
          ),
        )
      )
        return;
      await this.#mutate(
        (runtime, snapshot) => runtime.repository.resetLayout(snapshot, this.#scopeId),
        this.#t("Layout reset."),
        this.#selectedId,
      );
    }
    async #addReference(item: PlanningItem, form: HTMLFormElement): Promise<void> {
      const snapshot = this.#snapshot;
      if (!snapshot) return;
      const data = new FormData(form);
      const core = coreReferences(this.#contribution?.host);
      let target: PlanningReference["target"];
      try {
        target = targetFromForm(data, snapshot.items, core)!;
      } catch (error) {
        this.#invalid(plannerError(error, this.#t, this.#t("Planning change failed.")));
        return;
      }
      const reference: PlanningReference = {
        id: `reference-${crypto.randomUUID()}`,
        schemaVersion: 3,
        itemId: item.id,
        name: formText(data, "name").trim() || targetLabel(target, snapshot.items, core, this.#t),
        relation: "related",
        target,
        quantity: 1,
        notes: "",
        updatedAt: Date.now(),
      };
      await this.#mutate(
        async (runtime, snapshot) =>
          runtime.repository.put(snapshot, "planning_references", reference, 0),
        this.#t("Reference added."),
        item.id,
        `new-reference:${item.id}`,
      );
    }
    async #addConsequence(item: PlanningItem): Promise<void> {
      const consequence: PlanningConsequence = {
        id: `consequence-${crypto.randomUUID()}`,
        schemaVersion: 3,
        anchor: { scope: "item", itemId: item.id },
        kind: "world",
        title: this.#t("Planned consequence"),
        body: "",
        updatedAt: Date.now(),
      };
      await this.#mutate(
        async (runtime, snapshot) =>
          runtime.repository.put(snapshot, "planning_consequences", consequence, 0),
        this.#t("Consequence added."),
        item.id,
      );
    }
    async #addNote(item: PlanningItem): Promise<void> {
      const note: DmNote = {
        id: `note-${crypto.randomUUID()}`,
        schemaVersion: 3,
        title: this.#t("DM note"),
        body: "",
        anchorIds: [item.id],
        updatedAt: Date.now(),
      };
      await this.#mutate(
        async (runtime, snapshot) => runtime.repository.put(snapshot, "dm_notes", note, 0),
        this.#t("DM note added."),
        item.id,
      );
    }
    async #saveReference(
      reference: PlanningReference,
      form: HTMLFormElement,
      selectedId: string,
    ): Promise<void> {
      const snapshot = this.#snapshot;
      if (!snapshot) return;
      const data = new FormData(form);
      const quantity = Number(data.get("quantity"));
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
        this.#invalid(this.#t("Quantity must be a whole number from 1 to 1000."));
        return;
      }
      let target: PlanningReference["target"];
      try {
        target = targetFromForm(
          data,
          snapshot.items,
          coreReferences(this.#contribution?.host),
          reference.target,
        )!;
      } catch (error) {
        this.#invalid(plannerError(error, this.#t, this.#t("Planning change failed.")));
        return;
      }
      const next: PlanningReference = {
        ...reference,
        target,
        quantity,
        name: formText(data, "name").trim(),
        relation: formText(data, "relation") || "related",
        notes: formText(data, "notes").trim(),
        updatedAt: Date.now(),
      };
      if (next.name === "") {
        this.#invalid(this.#t("A reference name is required."));
        return;
      }
      await this.#putExisting(
        "planning_references",
        next,
        form,
        selectedId,
        this.#t("Reference saved."),
      );
    }
    async #saveConsequence(
      consequence: PlanningConsequence,
      form: HTMLFormElement,
      selectedId: string,
    ): Promise<void> {
      const snapshot = this.#snapshot;
      if (!snapshot) return;
      const data = new FormData(form);
      const anchorKey = formText(data, "anchor");
      const flow = snapshot.flows.find(
        (entry) =>
          `flow:${entry.id}` === anchorKey &&
          (entry.sourceId === selectedId || entry.targetId === selectedId),
      );
      if (anchorKey !== `item:${selectedId}` && !flow) {
        this.#invalid(
          this.#t("Choose this item or one of its existing flows for the consequence."),
        );
        return;
      }
      const anchor = flow
        ? { scope: "flow", flowId: flow.id }
        : { scope: "item", itemId: selectedId };
      let target: PlanningConsequence["target"];
      try {
        target = targetFromForm(
          data,
          snapshot.items,
          coreReferences(this.#contribution?.host),
          consequence.target,
          true,
        );
      } catch (error) {
        this.#invalid(plannerError(error, this.#t, this.#t("Planning change failed.")));
        return;
      }
      const { target: _previousTarget, ...base } = consequence;
      const next: PlanningConsequence = {
        ...base,
        ...(target ? { target } : {}),
        anchor,
        title: formText(data, "title").trim(),
        kind: (formText(data, "kind") || "world") as PlanningConsequence["kind"],
        body: formText(data, "body").trim(),
        updatedAt: Date.now(),
      };
      if (next.title === "") {
        this.#invalid(this.#t("A consequence title is required."));
        return;
      }
      await this.#putExisting(
        "planning_consequences",
        next,
        form,
        selectedId,
        this.#t("Consequence saved."),
      );
    }
    async #saveNote(note: DmNote, form: HTMLFormElement, selectedId: string): Promise<void> {
      const snapshot = this.#snapshot;
      if (!snapshot) return;
      const data = new FormData(form);
      let anchorIds: readonly string[];
      try {
        anchorIds = noteAnchors(formText(data, "anchorIds"), snapshot.items);
      } catch (error) {
        this.#invalid(plannerError(error, this.#t, this.#t("Planning change failed.")));
        return;
      }
      const next: DmNote = {
        ...note,
        anchorIds,
        title: formText(data, "title").trim(),
        body: formText(data, "body").trim(),
        updatedAt: Date.now(),
      };
      if (next.title === "") {
        this.#invalid(this.#t("A DM note title is required."));
        return;
      }
      await this.#putExisting("dm_notes", next, form, selectedId, this.#t("DM note saved."));
    }
    async #putExisting(
      collection: "planning_references" | "planning_consequences" | "dm_notes",
      value: PlanningReference | PlanningConsequence | DmNote,
      form: HTMLFormElement,
      selectedId: string,
      success: string,
    ): Promise<void> {
      const revision = this.#drafts.revision(form);
      if (revision === undefined) {
        this.#invalid(this.#t("This record changed or no longer exists. Reload the planner."));
        return;
      }
      await this.#mutate(
        async (runtime, snapshot) => runtime.repository.put(snapshot, collection, value, revision),
        success,
        selectedId,
        `${collection}:${value.id}`,
      );
    }
    async #deleteRecord(
      collection: Extract<
        CollectionId,
        "planning_references" | "planning_consequences" | "dm_notes"
      >,
      id: string,
      question: string,
      success: string,
      selectedId: string,
    ): Promise<void> {
      if (this.#busy || this.#needsReload || !confirm(question)) return;
      await this.#mutate(
        async (runtime, snapshot) => {
          this.#undoDelete = await runtime.repository.deleteRecords(snapshot, [
            { dataId: collection, key: id },
          ]);
        },
        success,
        selectedId,
        `${collection}:${id}`,
      );
    }
    async #repair(issue: PlanningIssue): Promise<void> {
      const snapshot = this.#snapshot;
      if (!snapshot || this.#busy || this.#needsReload) return;
      const question = repairQuestion(snapshot, issue, this.#t);
      if (question !== undefined && !confirm(question)) return;
      await this.#mutate(
        (runtime, current) => runtime.repository.repair(current, issue),
        this.#t("Planning data repaired."),
      );
    }
    /** Opens the item on its own canvas, where its links and flows are listed. */
    #editFromIssue(id: string, tab: IssueEditorTab): void {
      const item = this.#snapshot?.items.find((value) => value.id === id);
      if (!item || this.#busy) return;
      this.#revealItem(item);
      this.#edit(item.id, tab);
    }
    #invalid(message: string): void {
      this.#message = message;
      this.#messageKind = "alert";
      this.#render();
    }

    #bindDraft(
      form: HTMLFormElement,
      key: string,
      revision: number | undefined,
      actions: HTMLElement = form,
    ): void {
      this.#drafts.bind(form, key, revision, this.#t);
      const discard = actionButton(this.ownerDocument, this.#t("Discard edits"), () => {
        this.#drafts.clear(key);
        this.#render();
      });
      discard.dataset["viewAction"] = "";
      discard.hidden = !this.#drafts.has(key);
      actions.append(discard);
      const update = (): void => {
        discard.hidden = !this.#drafts.has(key);
      };
      form.addEventListener("input", update);
      form.addEventListener("change", update);
      const opening = this.#drafts.revision(form);
      if (this.#uncertainRecovered.has(key)) {
        form.dataset["recoveryUncertain"] = "";
        form.prepend(
          messageBlock(
            this.ownerDocument,
            this.#t(
              "This draft has an unconfirmed save. Check the saved data and copy any missing text, then discard this draft. It cannot be submitted again.",
            ),
            "alert",
          ),
        );
      }
      if (opening !== revision)
        form.prepend(
          messageBlock(
            this.ownerDocument,
            this.#t(
              "This record changed since editing began. Copy your edits, then discard them to load the saved version.",
            ),
            "alert",
          ),
        );
    }

    #removedDrafts(document: Document, root: HTMLElement, snapshot: PlanningSnapshot): void {
      for (const [key, draft] of this.#drafts.entries()) {
        if (key === `new-item:${this.#newItem?.id}` || snapshot.revisions.has(key)) continue;
        if (
          (key.startsWith("new-flow:") || key.startsWith("new-reference:")) &&
          snapshot.items.some((item) => item.id === key.slice(key.indexOf(":") + 1))
        )
          continue;
        const details = document.createElement("details");
        const title = document.createElement("summary");
        title.textContent = this.#t("Unsaved edits to a removed record: {0}", {
          "0": draft.values["title"] || draft.values["name"] || this.#t("Planning record"),
        });
        const content = document.createElement("pre");
        content.textContent = Object.entries(draft.values)
          .map(([field, value]) => `${field}: ${value}`)
          .join("\n\n");
        const discard = actionButton(document, this.#t("Discard removed record edits"), () => {
          this.#drafts.clear(key);
          this.#render();
        });
        discard.dataset["viewAction"] = "";
        details.className = "dm-planner-removed-draft";
        details.append(title, content, discard);
        root.append(details);
      }
    }

    #acceptCommittedDrafts(): void {
      for (const key of this.#committedDrafts) {
        if (key === `new-item:${this.#newItem?.id}`) this.#newItem = undefined;
        this.#drafts.clear(key);
      }
      this.#committedDrafts.clear();
      this.#syncEdits();
    }

    #recoveryValue(): PlannerRecovery {
      const item =
        this.#newItem && !this.#committedDrafts.has(`new-item:${this.#newItem.id}`)
          ? this.#newItem
          : undefined;
      const drafts = [...this.#drafts.entries()].filter(([key]) => !this.#committedDrafts.has(key));
      const keys = new Set(drafts.map(([key]) => key));
      if (item) keys.add(`new-item:${item.id}`);
      return {
        format: "dm-tools-planner-drafts.v1",
        drafts,
        provisional: item
          ? {
              id: item.id,
              kind: item.kind,
              parentId: item.parentId,
              title: item.title,
              updatedAt: item.updatedAt,
            }
          : null,
        unconfirmed: [...this.#unconfirmedDrafts].filter((key) => keys.has(key)),
        editor: this.#editorId ?? this.#selectedId ?? null,
        tab:
          this.#dialogTab === "links" || this.#dialogTab === "notes" ? this.#dialogTab : "details",
      };
    }
    #checkpoint(): void {
      if (
        !this.#recoveryStore ||
        this.#recovery ||
        this.#invalidRecovery !== undefined ||
        !this.#runtime ||
        this.#runtime.signal.aborted ||
        this.#contribution?.signal.aborted ||
        !this.isConnected
      )
        return;
      const value = this.#recoveryValue(),
        keys = new Set(value.drafts.map(([key]) => key));
      if (value.provisional) keys.add(`new-item:${value.provisional.id}`);
      this.#unconfirmedDrafts = new Set(value.unconfirmed);
      this.#uncertainRecovered = new Set(
        [...this.#uncertainRecovered].filter((key) => keys.has(key)),
      );
      try {
        if (value.drafts.length || value.provisional) this.#recoveryStore.save(value);
        else this.#recoveryStore.clear();
        this.#recoveryUnavailable = false;
      } catch {
        this.#recoveryUnavailable = true;
      }
    }
    #recoveryPanel(): HTMLElement {
      const panel = recoveryPanel(this.ownerDocument, this.#t, {
        pending: !!this.#recovery || this.#invalidRecovery !== undefined,
        invalid: this.#invalidRecovery !== undefined,
        unavailable: this.#recoveryUnavailable,
        resume: () => this.#resumeRecovery(),
        discard: () => {
          if (!confirm(this.#t("Discard this tab's recovered planner drafts?"))) return;
          try {
            this.#recoveryStore?.clear();
            this.#recovery = undefined;
            this.#invalidRecovery = undefined;
            this.#recoveryUnavailable = false;
            this.#render();
          } catch {
            this.#recoveryUnavailable = true;
            this.#render();
          }
        },
        download: () =>
          downloadDrafts(
            this.ownerDocument,
            this.#invalidRecovery ??
              JSON.stringify(this.#recovery ?? this.#recoveryValue(), null, 2),
          ),
      });
      for (const button of panel.querySelectorAll("button")) button.disabled = this.#busy;
      return panel;
    }
    #recoveryNotice(): void {
      if (this.#recovery || this.#invalidRecovery !== undefined) return;
      const existing = this.querySelector<HTMLElement>("[data-planner-recovery]");
      if (!this.#newItem && !this.#drafts.entries().next().value && !this.#recoveryUnavailable) {
        existing?.remove();
        return;
      }
      const state = String(this.#recoveryUnavailable);
      if (existing?.dataset["recoveryState"] === state) return;
      const panel = this.#recoveryPanel();
      panel.dataset["recoveryState"] = state;
      if (existing) existing.replaceWith(panel);
      else
        (
          this.querySelector(".dm-planner-dialog-body") ?? this.querySelector(".dm-planner-shell")
        )?.prepend(panel);
    }
    #resumeRecovery(): void {
      const recovery = this.#recovery,
        snapshot = this.#snapshot;
      if (!recovery || !snapshot || this.#busy) return;
      this.#newItem = recovery.provisional ? provisionalItem(recovery.provisional) : undefined;
      this.#unconfirmedDrafts = new Set(recovery.unconfirmed);
      this.#uncertainRecovered = new Set(recovery.unconfirmed);
      this.#drafts.restore(recovery.drafts);
      if (this.#newItem && snapshot.items.some((item) => item.id === this.#newItem!.id)) {
        const from = `new-item:${this.#newItem.id}`,
          to = `planning_items:${this.#newItem.id}`;
        this.#drafts.rekey(from, to);
        if (this.#unconfirmedDrafts.delete(from)) {
          this.#unconfirmedDrafts.add(to);
          this.#uncertainRecovered.delete(from);
          this.#uncertainRecovered.add(to);
        }
        this.#newItem = undefined;
      }
      const selected =
        snapshot.items.find((item) => item.id === recovery.editor) ??
        (this.#newItem?.id === recovery.editor ? this.#newItem : undefined);
      this.#editorId = selected?.id;
      this.#readerId = undefined;
      this.#dialogTab = recovery.tab;
      if (selected) {
        this.#scopeId = selected.parentId;
        if (!this.#newItem) this.#selectOnly(selected.id);
      }
      this.#targetPending = false;
      this.#recovery = undefined;
      this.#message = this.#t("Drafts restored for review. Newer saved changes are protected.");
      this.#messageKind = "status";
      this.#syncEdits();
      this.#render();
      if (this.#editorId) this.#showEditorTab(this.#dialogTab);
      else this.querySelector<HTMLElement>(".dm-planner-viewport")?.focus();
    }

    #syncEdits(): void {
      const dirty =
        (!!this.#newItem && !this.#committedDrafts.has(`new-item:${this.#newItem.id}`)) ||
        [...this.#drafts.entries()].some(([key]) => !this.#committedDrafts.has(key));
      this.#contribution?.edits?.set({ dirty, saving: this.#writing, retainOnQueryChange: true });
      this.#checkpoint();
      this.#recoveryNotice();
      this.#live?.wake();
    }

    async #mutate(
      operation: (runtime: DmToolsRuntime, snapshot: PlanningSnapshot) => Promise<unknown>,
      success: string,
      selected?: string,
      draftKey?: string,
    ): Promise<boolean> {
      const runtime = this.#runtime;
      const original = this.#snapshot;
      if (runtime === undefined || original === undefined || this.#busy || this.#needsReload)
        return false;
      this.#busy = true;
      this.#message = this.#t("Saving…");
      this.#messageKind = "status";
      this.#render();
      if (draftKey && this.#uncertainRecovered.has(draftKey)) {
        this.#busy = false;
        this.#invalid(
          this.#t(
            "This draft has an unconfirmed save. Check the saved data and copy any missing text, then discard this draft. It cannot be submitted again.",
          ),
        );
        return false;
      }
      if (draftKey) this.#unconfirmedDrafts.add(draftKey);
      this.#writing = true;
      this.#syncEdits();
      try {
        await operation(runtime, original);
        if (this.#runtime !== runtime || !this.isConnected) return false;
        // A confirmed write must not be offered again if the following read fails.
        if (draftKey) {
          this.#committedDrafts.add(draftKey);
          this.#unconfirmedDrafts.delete(draftKey);
          this.#syncEdits();
        }
        const request = new AbortController();
        this.#readRequest?.abort();
        this.#readRequest = request;
        this.#live?.consume();
        const snapshot = await runtime.repository.load(request.signal);
        if (this.#runtime !== runtime || request.signal.aborted || !this.isConnected) return false;
        this.#acceptCommittedDrafts();
        if (!selected || !this.#selection.items.has(selected)) this.#selectOnly(selected);
        this.#selectedId = selected;
        this.#snapshot = snapshot;
        this.#message = success;
        if (this.#targetPending) this.#applyTarget();
        return true;
      } catch (error) {
        if (this.#runtime === runtime && this.isConnected) {
          this.#needsReload = true;
          this.#fail(error, this.#t("Planning change failed."));
        }
        return false;
      } finally {
        if (this.#runtime === runtime && this.isConnected) {
          this.#busy = false;
          this.#writing = false;
          this.#syncEdits();
          this.#render();
        }
      }
    }
    #fail(error: unknown, fallback: string): void {
      this.#message = plannerError(error, this.#t, fallback);
      this.#messageKind = "alert";
    }
    #unavailable(message: string): void {
      this.replaceChildren(messageBlock(this.ownerDocument, message, "alert"));
      const link = this.ownerDocument.createElement("a");
      link.textContent = this.#t("Open campaign canvas");
      link.href = plannerLink(this.#contribution?.addon.id ?? "dm-tools");
      this.append(link);
    }
  }
  customElements.define(tag, PlannerElement);
  return tag;
}

/**
 * The Settings fields that place an item: its kind, the type its kind asks
 * for, and its parent. Returns a refresh that shows the groups the current
 * choices reveal; `existing` items explain what moving them keeps.
 */
function appendItemStructure(
  document: Document,
  container: HTMLElement,
  item: PlanningItem,
  items: readonly PlanningItem[],
  t: PlannerTranslator,
  existing: boolean,
): () => void {
  const kind = choiceField(document, t("Kind"), "kind", item.kind, [
    ["plotline", t("Plotline")],
    ["quest", t("Quest")],
    ["event", t("Event")],
    ["branch", t("Branch")],
  ]);
  const event = dependentGroup(
    document,
    t("Because it is an event"),
    choiceField(document, t("Event type"), "eventType", item.eventType ?? "story", [
      ["story", t("Story")],
      ["encounter", t("Encounter")],
      ["puzzle", t("Puzzle")],
    ]),
  );
  const branch = dependentGroup(
    document,
    t("Because it is a branch"),
    choiceField(document, t("Branch type"), "branchType", item.branchType ?? "decision", [
      ["decision", t("Decision")],
      ["condition", t("Condition")],
      ["random", t("Random")],
    ]),
  );
  const parents = availableParents(items, item.id).map(
    (parent) =>
      [
        parent.id,
        scopeTrail(items, parent.id)
          .map((entry) => entry.title)
          .join(" / "),
      ] as const,
  );
  const parent = selectField(document, t("Parent"), "parentId", item.parentId ?? "", [
    ["", t("Campaign")],
    ...parents,
  ]);
  const moved = dependentGroup(
    document,
    t("Because you chose a different parent"),
    fieldHelp(
      document,
      t(
        "Moving an item keeps its children and annotations. Connected story flows must stay on the same canvas.",
      ),
    ),
  );
  container.append(kind, event, branch, parent, moved);
  const parentSelect = parent.querySelector("select")!;
  const refresh = (): void => {
    const value = choiceValue(kind, "kind");
    event.hidden = value !== "event";
    branch.hidden = value !== "branch";
    moved.hidden = !existing || parentSelect.value === (item.parentId ?? "");
  };
  container.addEventListener("change", refresh);
  return refresh;
}

/** A section that waits for something, saying why instead of showing its fields. */
function unavailableSection(document: Document, section: HTMLElement, why: string): void {
  section.classList.add("dm-form-section-unavailable");
  section.setAttribute("aria-disabled", "true");
  const reason = document.createElement("p");
  reason.className = "dm-form-section-why";
  reason.textContent = why;
  section.append(reason);
}

/** Scrolls an editor section into view and moves focus to its first field or heading. */
function showFormSection(section: HTMLElement, smooth = true): void {
  const reduced = section.ownerDocument.defaultView?.matchMedia(
    "(prefers-reduced-motion: reduce)",
  ).matches;
  section.scrollIntoView({ block: "start", behavior: smooth && !reduced ? "smooth" : "auto" });
  (
    section.querySelector<HTMLElement>(
      "input:not([type=hidden]):not(:disabled), select:not(:disabled), textarea:not(:disabled)",
    ) ?? section.querySelector<HTMLElement>(":scope > h3")
  )?.focus({ preventScroll: true });
}

function kindLabel(kind: PlanningKind, t: PlannerTranslator): string {
  switch (kind) {
    case "plotline":
      return t("Plotline");
    case "quest":
      return t("Quest");
    case "event":
      return t("Event");
    case "branch":
      return t("Branch");
  }
}

function orthogonalPath(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
): string {
  const middle = sourceX + (targetX - sourceX) / 2;
  return `M ${sourceX} ${sourceY} H ${middle} V ${targetY} H ${targetX}`;
}
function subtype(item: PlanningItem): string {
  return item.kind === "event"
    ? (item.eventType ?? "event")
    : item.kind === "branch"
      ? (item.branchType ?? "branch")
      : item.kind;
}
function flowKindOptions(
  source: PlanningItem,
  t: PlannerTranslator = plannerTranslator(),
): readonly (readonly [string, string])[] {
  return source.kind === "branch"
    ? [
        ["continues", t("Continues")],
        ["option", t("Option")],
      ]
    : [["continues", t("Continues")]];
}
function flowDescription(snapshot: PlanningSnapshot, flow: PlanningFlow): string {
  const source = snapshot.items.find((item) => item.id === flow.sourceId);
  const target = snapshot.items.find((item) => item.id === flow.targetId);
  return `${source?.title ?? flow.sourceId} → ${target?.title ?? flow.targetId}${flow.label ? `: ${flow.label}` : ""}`;
}
