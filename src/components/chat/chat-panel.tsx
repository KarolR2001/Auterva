"use client";

import { ArrowDown, CircleAlert, Send } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";

import { useReportChatUnread } from "../panel/chat-unread";
import { useUnsavedChanges } from "../panel/unsaved-changes-guard";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import {
  appendMessages, classifySend, isSessionLoss, parseFrame, prependMessages, readOwnIds, reconnectDelay, wordAt,
  READ_DWELL_MS, TYPING_EXPIRY_MS, TYPING_THROTTLE_MS, type ChatMessage, type SendFailure, type ServerFrame,
} from "./chat-protocol";
import { clearPending, loadDraft, loadPending, saveDraft, savePending } from "./draft-store";
import { newClientUuid } from "@/lib/client-uuid";
import styles from "./chat.module.css";

type Props = {
  accountId: string;
  organizationId: string;
  conversationId: string | null;
  apiBase: string; // "/api/admin/chat"
  peerLabel: string;
  companyName: string;
  /** Instrumental form for the subtitle ("kontakt z Autervą"); defaults to peerLabel. */
  peerWith?: string;
  /** Genitive form for "Napisz do …" ("do Autervy"); defaults to peerLabel. */
  peerTo?: string;
  loginHref: string;
  /** Sender label of own messages; defaults to the company name (company panel). The superadmin inbox signs "Auterva". */
  ownLabel?: string;
  /** Who owns the draft in the composer hint ("Szkic Auterva · odbiorca: …"); defaults to the company name. */
  draftOwner?: string;
  /** Replaces the default subtitle (the superadmin inbox states the recipient there). */
  subtitle?: string;
  emptyText?: string;
  /** Fills the pane of a split view instead of the page height. */
  embedded?: boolean;
  /** Archived company (D-23): history only, no composer, no typing and no read signals. */
  readOnly?: boolean;
  /** The server answered that the company is archived (409 / WebSocket error): the host view switches to read-only. */
  onArchived?: () => void;
  /** The inbox reports the sum of all conversations itself, so one open conversation must not overwrite it. */
  reportsUnread?: boolean;
};

type History = {
  conversationId: string | null; messages: ChatMessage[]; olderCursor: string | null; newerCursor: string | null; hasNewer: boolean;
};
type Pending = { clientMessageId: string; body: string; status: "sending" | "failed" | "uncertain"; failure: SendFailure | null };
/** Gap after `backlog:"refetch"` (#393): live messages wait here until HTTP has filled everything after the own cursor. */
type GapFill = { live: { message: ChatMessage; cursor: string | null }[]; fetched: Set<string>; failed: boolean };

const MAX_CODE_POINTS = 4000;
const time = new Intl.DateTimeFormat("pl-PL", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Warsaw" });
const day = new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "long", timeZone: "Europe/Warsaw" });

function wsUrl(organizationId: string, after: string | null) {
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}/ws?organizationId=${encodeURIComponent(organizationId)}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
}

export function ChatPanel({ accountId, organizationId, conversationId: initialConversation, apiBase, peerLabel, companyName, peerWith, peerTo, loginHref,
  ownLabel, draftOwner, subtitle, emptyText, embedded = false, readOnly = false, onArchived, reportsUnread = true }: Props) {
  const [phase, setPhase] = useState<"loading" | "error" | "ready">("loading");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState(initialConversation);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [connection, setConnection] = useState<"connecting" | "online" | "reconnecting" | "session-lost">("connecting");
  const [peerTyping, setPeerTyping] = useState(false);
  const [readThrough, setReadThrough] = useState<string | null>(null);
  const [newBelow, setNewBelow] = useState(0);
  const [pending, setPendingState] = useState<Pending | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [gap, setGap] = useState<"loading" | "error" | null>(null);
  const conversationKey = conversationId ?? `org:${organizationId}`;
  const [draft, setDraft] = useState("");
  const [draftKeyLoaded, setDraftKeyLoaded] = useState<string | null>(null);
  const shellReportUnread = useReportChatUnread();
  const reportUnread = useCallback((count: number) => { if (reportsUnread) shellReportUnread(count); }, [reportsUnread, shellReportUnread]);
  const readOnlyRef = useRef(readOnly);
  const onArchivedRef = useRef(onArchived);
  useEffect(() => { readOnlyRef.current = readOnly; onArchivedRef.current = onArchived; });
  // A request that outlives this panel (conversation switched) must not call back into the host.
  useEffect(() => () => { onArchivedRef.current = undefined; }, []);

  const list = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const atBottom = useRef(true);
  // For a reader of older messages: the first visible one, its distance from the top of the history and its height.
  const reading = useRef<{ message: HTMLElement; top: number; height: number } | null>(null);
  // Size of the history that `atBottom` and `reading` were measured in.
  const listSize = useRef<{ width: number; height: number } | null>(null);
  // The last click scrolled the page to show the whole field, so the pointer is no longer over the clicked text.
  const movedByClick = useRef(false);
  const prependHeight = useRef<number | null>(null);
  const socket = useRef<WebSocket | null>(null);
  // Resume point: the list holds every message up to it, so a reconnect with `after` can never skip one.
  const cursor = useRef<string | null>(null);
  const gapFill = useRef<GapFill | null>(null);
  const gapRun = useRef(0);
  const attempts = useRef(0);
  const retryTimer = useRef<number | null>(null);
  const typingSent = useRef(0);
  const typingTimer = useRef<number | null>(null);
  const lastReadSent = useRef<string | null>(null);
  const unreadFromServer = useRef(0);
  const messagesRef = useRef(messages);
  const pendingRef = useRef<Pending | null>(null);
  // The ref is updated together with the state: the key-change effect must never see a stale pending message.
  const setPending = useCallback((next: Pending | null) => { pendingRef.current = next; setPendingState(next); }, []);
  // The text in the field was typed in this panel, not only read back from storage.
  const draftEdited = useRef(false);
  const keyRef = useRef(conversationKey);
  const [retryExpired, setRetryExpired] = useState<Pending | null>(null);

  // The draft and an unconfirmed message belong to (account, conversation): load them when the key changes (C-F124).
  // A first conversation moves from `org:` to its id once known: what the user typed or failed to send moves along.
  useEffect(() => {
    const previous = keyRef.current;
    keyRef.current = conversationKey;
    const moved = previous !== conversationKey && previous.startsWith("org:");
    // Left under `org:` by a panel that was closed or reloaded before it learned the id (#540): this one takes it over.
    const first = `org:${organizationId}`;
    if (!moved && conversationKey !== first) {
      const [draftLeft, pendingLeft] = [loadDraft(accountId, first), loadPending(accountId, first)];
      if (draftLeft && !loadDraft(accountId, conversationKey)) saveDraft(accountId, conversationKey, draftLeft);
      saveDraft(accountId, first, "");
      if (pendingLeft && !loadPending(accountId, conversationKey)) {
        savePending(accountId, conversationKey, pendingLeft);
        clearPending(accountId, first);
      }
    }
    // A draft already stored for the conversation is newer than one only read back from `org:`, but never than typed text.
    const storedDraft = loadDraft(accountId, conversationKey);
    // Counted from the queued state: an edit made after the new key was drawn, but before this effect, stays (#532).
    setDraft((current) => (moved && current && (draftEdited.current || !storedDraft) ? current : storedDraft));
    if (moved) saveDraft(accountId, previous, "");
    const carried = moved ? pendingRef.current : null;
    if (carried) {
      savePending(accountId, conversationKey, { clientMessageId: carried.clientMessageId, body: carried.body,
        status: carried.status === "failed" ? "failed" : "uncertain", message: carried.failure?.message ?? classifySend(null, null, null).message });
      clearPending(accountId, previous);
    } else {
      const stored = loadPending(accountId, conversationKey);
      setPending(stored && { clientMessageId: stored.clientMessageId, body: stored.body, status: stored.status,
        failure: { kind: stored.status, retryAfter: null, message: stored.message || classifySend(null, null, null).message } });
    }
    setDraftKeyLoaded(conversationKey);
  }, [accountId, conversationKey, organizationId, setPending]);
  useEffect(() => {
    if (draftKeyLoaded === conversationKey) saveDraft(accountId, conversationKey, draft);
  }, [accountId, conversationKey, draft, draftKeyLoaded]);
  // A chat draft never blocks leaving (exception of #14), but a message that was not confirmed does: it is warned about.
  useUnsavedChanges({ dirty: draft.length > 0, chatDraft: true });
  // The unsent message is persisted locally (savePending), so leaving keeps it: the guard names the exit accordingly.
  useUnsavedChanges({ dirty: pending !== null, contextLabel: "Wiadomość czeka na wysłanie", keepsEntry: true });
  const retryAfter = pending?.failure?.retryAfter ?? null;
  useEffect(() => {
    if (!pending || !retryAfter) return;
    const timer = window.setTimeout(() => setRetryExpired(pending), retryAfter * 1000);
    return () => window.clearTimeout(timer);
  }, [pending, retryAfter]);
  const retryBlocked = retryAfter !== null && retryExpired !== pending;

  const settle = useCallback((key: string) => { clearPending(accountId, key); setPending(null); }, [accountId, setPending]);
  /** The server holds the unconfirmed message: recognised by its idempotency key, never by its text (#526). */
  const confirmPending = useCallback((stored: ChatMessage[]) => {
    const key = pendingRef.current?.clientMessageId;
    if (key && stored.some((message) => message.own && message.clientMessageId === key)) settle(keyRef.current);
  }, [settle]);

  useEffect(() => { messagesRef.current = messages; }, [messages]);

  const showHistory = useCallback((page: History, mode: "replace" | "older" | "newer") => {
    if (page.conversationId) setConversationId(page.conversationId);
    confirmPending(page.messages);
    if (mode === "older") {
      prependHeight.current = list.current?.scrollHeight ?? null;
      setMessages((current) => prependMessages(current, page.messages));
      setOlderCursor(page.olderCursor);
    } else if (mode === "newer") {
      setMessages((current) => appendMessages(current, page.messages));
      if (page.newerCursor) cursor.current = page.newerCursor;
    } else {
      setMessages(page.messages);
      setOlderCursor(page.olderCursor);
      cursor.current = page.newerCursor;
    }
  }, [confirmPending]);

  const fetchHistory = useCallback(async (query: string): Promise<History> => {
    const response = await fetch(`${apiBase}/messages/?${query}`, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    return (await response.json()) as History;
  }, [apiBase]);

  const loadFirstPage = useCallback(async () => {
    setPhase("loading");
    try {
      showHistory(await fetchHistory("limit=30"), "replace");
      setPhase("ready");
    } catch { setPhase("error"); }
  }, [fetchHistory, showHistory]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch on mount
    void loadFirstPage();
  }, [loadFirstPage]);

  async function loadOlder() {
    if (!olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    try { showHistory(await fetchHistory(`limit=30&before=${encodeURIComponent(olderCursor)}`), "older"); }
    catch { setAnnouncement("Nie udało się wczytać starszych wiadomości. Spróbuj ponownie."); }
    finally { setLoadingOlder(false); }
  }

  // A message from the live channel (or the own send): appended only behind a complete list, otherwise held back.
  const receive = useCallback((message: ChatMessage, at: string | null) => {
    if (gapFill.current) { gapFill.current.live.push({ message, cursor: at }); return; }
    if (at) cursor.current = at;
    setMessages((current) => {
      const next = appendMessages(current, [message]);
      if (next !== current && !message.own && !atBottom.current) setNewBelow((count) => count + 1);
      return next;
    });
  }, []);

  const catchUp = useCallback(async () => {
    // backlog "refetch" (#393): the socket lives from the server head, so everything after the own cursor is read over
    // HTTP page by page (the database is the source of truth); only then the held live messages and their cursor follow.
    const fill = gapFill.current;
    if (!fill) return;
    const run = ++gapRun.current;
    setGap("loading");
    // A retry empties the status region, so a repeated failure is announced again (same text, no role="alert").
    if (fill.failed) setAnnouncement("");
    try {
      for (;;) {
        const after = cursor.current;
        const page = await fetchHistory(after ? `limit=100&after=${encodeURIComponent(after)}` : "limit=30");
        if (gapRun.current !== run) return; // superseded by a newer ready
        if (page.hasNewer && (!page.newerCursor || page.newerCursor === after)) throw new Error("NO_PROGRESS");
        for (const message of page.messages) fill.fetched.add(message.id);
        showHistory(page, after ? "newer" : "replace");
        if (!page.hasNewer) break;
      }
    } catch {
      if (gapRun.current !== run) return;
      // The cursor stays at the last complete page: the retry and every reconnect continue from there.
      fill.failed = true;
      setGap("error");
      setAnnouncement("Nie udało się wczytać wiadomości z czasu rozłączenia.");
      return;
    }
    gapFill.current = null;
    setGap(null);
    if (fill.failed) setAnnouncement("Uzupełniono wiadomości z czasu rozłączenia.");
    // Live frames come in order: the newest one is ahead of HTTP only when HTTP has not returned it yet.
    const newest = [...fill.live].reverse().find((entry) => entry.cursor);
    if (newest && !fill.fetched.has(newest.message.id)) cursor.current = newest.cursor;
    const held = fill.live.map((entry) => entry.message);
    if (held.length) {
      setMessages((current) => {
        const next = appendMessages(current, held);
        const fresh = next.length - current.length;
        if (fresh > 0 && !atBottom.current && held.some((message) => !message.own)) setNewBelow((count) => count + fresh);
        return next;
      });
    }
  }, [fetchHistory, showHistory]);

  const applyFrame = useCallback((frame: ServerFrame) => {
    // The frame may name a first conversation before (or without) an HTTP answer (#532). The socket serves this company
    // alone, and an already known conversation is never replaced.
    if ("conversationId" in frame && frame.conversationId) {
      const named = frame.conversationId;
      setConversationId((current) => current ?? named);
    }
    switch (frame.type) {
      case "ready":
        attempts.current = 0;
        setConnection("online");
        unreadFromServer.current = frame.state.unread;
        reportUnread(frame.state.unread);
        setReadThrough(frame.state.peerMessageId);
        if (frame.backlog === "refetch" || (!cursor.current && frame.cursor)) {
          // ready.cursor is the server head here, not the client's position: the own cursor stays until the gap is filled.
          // Without an own cursor (the list was empty) the server replays nothing, so what it already holds is read too (#552).
          gapFill.current = { live: [], fetched: new Set(), failed: false };
          void catchUp();
        } else {
          // Replay starts at the own cursor; it supersedes an unfinished gap fill of an earlier socket.
          if (gapFill.current) { gapRun.current += 1; gapFill.current = null; setGap(null); }
          if (frame.cursor) cursor.current = frame.cursor;
        }
        break;
      case "sync":
        unreadFromServer.current = frame.state.unread;
        reportUnread(frame.state.unread);
        setReadThrough(frame.state.peerMessageId);
        break;
      case "message":
        if (!frame.message.own) setPeerTyping(false);
        confirmPending([frame.message]);
        receive(frame.message, frame.cursor);
        break;
      case "sent":
        confirmPending([frame.message]);
        receive(frame.message, frame.cursor);
        break;
      case "read":
        if (frame.own) {
          if (typeof frame.unread === "number") { unreadFromServer.current = frame.unread; reportUnread(frame.unread); }
        } else setReadThrough(frame.messageId);
        break;
      case "typing":
        if (typingTimer.current) window.clearTimeout(typingTimer.current);
        setPeerTyping(frame.active);
        if (frame.active) typingTimer.current = window.setTimeout(() => setPeerTyping(false), TYPING_EXPIRY_MS);
        break;
      case "error":
        if (frame.code === "CHAT_ORGANIZATION_ARCHIVED") onArchivedRef.current?.();
        break;
    }
  }, [catchUp, confirmPending, receive, reportUnread]);

  // Live channel: after the first page; reconnects from the last cursor, never on a revoked session (4401).
  useEffect(() => {
    if (phase !== "ready") return;
    let closed = false;
    const connect = () => {
      if (closed) return;
      setConnection((state) => (state === "online" ? "reconnecting" : state === "session-lost" ? state : state === "connecting" ? state : "reconnecting"));
      let ws: WebSocket;
      try { ws = new WebSocket(wsUrl(organizationId, cursor.current)); } catch { schedule(); return; }
      socket.current = ws;
      ws.onmessage = (event) => { if (closed) return; const frame = parseFrame(event.data); if (frame) applyFrame(frame); };
      ws.onclose = (event) => {
        if (socket.current === ws) socket.current = null;
        if (closed) return;
        if (isSessionLoss(event.code)) { closed = true; setConnection("session-lost"); return; }
        schedule();
      };
    };
    const schedule = () => {
      if (closed) return;
      setConnection("reconnecting");
      retryTimer.current = window.setTimeout(connect, reconnectDelay(attempts.current));
      attempts.current += 1;
    };
    // A socket that outlived the outage may be dead without a close event, so the return of the network replaces it (#552).
    const onOnline = () => {
      if (closed) return;
      const stale = socket.current;
      if (stale) { stale.onmessage = null; stale.onclose = null; stale.close(1000); }
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
      attempts.current = 0;
      connect();
    };
    connect();
    window.addEventListener("online", onOnline);
    return () => {
      closed = true;
      window.removeEventListener("online", onOnline);
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
      if (typingTimer.current) window.clearTimeout(typingTimer.current);
      socket.current?.close(1000);
      socket.current = null;
    };
  }, [phase, organizationId, applyFrame]);

  // Scrolling: follow only a reader who is at the bottom; older pages keep the visible position.
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    if (prependHeight.current !== null) {
      element.scrollTop += element.scrollHeight - prependHeight.current;
      prependHeight.current = null;
    } else if (atBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages, pending, phase]);

  // The history changes its size (#506): a turned phone, another window size, a growing field or the gap notice. The newest
  // message stays in view, and a reader of older ones keeps the first visible message in place. Only the history scrolls.
  useLayoutEffect(() => {
    const element = list.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      listSize.current = { width: element.clientWidth, height: element.clientHeight };
      const seen = reading.current;
      if (atBottom.current) element.scrollTop = element.scrollHeight;
      else if (seen?.message.isConnected) {
        const box = seen.message.getBoundingClientRect();
        // A message cut off at the top keeps the same share of itself visible, also when its text wraps differently now.
        const top = seen.top < 0 ? (seen.top / seen.height) * box.height : seen.top;
        // Rounded here: WebKit cuts off the fraction, which would add up with every turn.
        element.scrollTop = Math.round(element.scrollTop + box.top - element.getBoundingClientRect().top - top);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The field grows with its text (also after a draft is read back or sent) and the list keeps its newest message in view.
  useLayoutEffect(() => {
    const field = composer.current;
    if (field && !(typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))) {
      field.style.height = "auto";
      field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
    }
    if (list.current && atBottom.current) list.current.scrollTop = list.current.scrollHeight;
    // A line added at the edge of the screen (#526); a field already in view does not move the page.
    if (field && document.activeElement === field) field.scrollIntoView?.({ block: "nearest" });
  }, [draft, phase]);

  function onScroll() {
    const element = list.current;
    if (!element) return;
    // Already resized, but not yet put back in place by the observer above: this position says nothing about the reader.
    const size = listSize.current;
    if (size && (size.width !== element.clientWidth || size.height !== element.clientHeight)) return;
    atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    reading.current = null;
    if (atBottom.current) { setNewBelow(0); return; }
    const edge = element.getBoundingClientRect().top;
    for (const message of element.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const box = message.getBoundingClientRect();
      if (box.bottom <= edge) continue;
      reading.current = { message, top: box.top - edge, height: box.height };
      break;
    }
  }
  function showNew() {
    const element = list.current;
    if (element) element.scrollTop = element.scrollHeight;
    atBottom.current = true;
    setNewBelow(0);
    composer.current?.focus();
  }

  // "Read" only after the newest message of the other side was really visible for ~500 ms (C-F127): not on connect,
  // preload or dashboard. The cursor is written by the server on this frame alone.
  const lastPeerMessage = useMemo(() => [...messages].reverse().find((message) => !message.own) ?? null, [messages]);
  const lastPeerId = lastPeerMessage?.id ?? null;
  useEffect(() => {
    if (!lastPeerId || connection !== "online") return;
    const element = list.current?.querySelector<HTMLElement>(`[data-message-id="${lastPeerId}"]`);
    if (!element || typeof IntersectionObserver === "undefined") return;
    let timer: number | null = null;
    const visible = { intersecting: false };
    const arm = () => {
      if (timer) { window.clearTimeout(timer); timer = null; }
      if (readOnlyRef.current || !visible.intersecting || document.visibilityState !== "visible" || lastReadSent.current === lastPeerId) return;
      timer = window.setTimeout(() => {
        const ws = socket.current;
        if (ws?.readyState === WebSocket.OPEN && lastReadSent.current !== lastPeerId) {
          ws.send(JSON.stringify({ type: "read", messageId: lastPeerId }));
          lastReadSent.current = lastPeerId;
        }
      }, READ_DWELL_MS);
    };
    const observer = new IntersectionObserver((entries) => {
      // A message taller than the list can never reach 60% of itself: it counts when it fills most of the list.
      visible.intersecting = entries.some((entry) => entry.isIntersecting && (entry.intersectionRatio >= 0.6
        || (entry.rootBounds !== null && entry.rootBounds.height > 0 && entry.intersectionRect.height >= 0.6 * entry.rootBounds.height)));
      arm();
    }, { root: list.current, threshold: Array.from({ length: 21 }, (_, step) => step / 20) });
    observer.observe(element);
    document.addEventListener("visibilitychange", arm);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", arm);
      if (timer) window.clearTimeout(timer);
    };
  }, [lastPeerId, connection]);

  // #515: a field partly under the edge of the screen or the bottom navigation comes into view whole as soon as it is entered.
  function revealComposer() { composer.current?.scrollIntoView?.({ block: "nearest" }); }
  // Calls back once when the current press ends. A disabled button swallows mouseup but not pointerup, a drag of selected
  // text ends with dragend alone, and after a touch pointerup comes before the press, so mouseup has to end it.
  function onRelease(run: (event: Event) => void) {
    const press = new AbortController();
    const end = (event: Event) => { press.abort(); run(event); };
    for (const type of ["pointerup", "mouseup", "dragend"]) window.addEventListener(type, end, { signal: press.signal });
  }
  // A press ends with a click, except when it is released outside the field, drags the selected text or opens the
  // context menu (#526).
  function onFieldPress() {
    onRelease((event) => {
      const clicked = event.type !== "dragend" && event.target === composer.current;
      if (!clicked && document.activeElement === composer.current) revealComposer();
    });
  }
  function onFieldClick(event: MouseEvent<HTMLTextAreaElement>) {
    const top = event.currentTarget.getBoundingClientRect().top;
    revealComposer();
    if (event.detail === 1) movedByClick.current = event.currentTarget.getBoundingClientRect().top !== top;
  }
  // The second press of a double click then selects the word at the caret of the first one; the browser would take the word
  // that is now under the pointer, or leave the field.
  function onSecondPress(event: MouseEvent) {
    const field = composer.current;
    if (event.detail !== 2 || event.button !== 0 || !movedByClick.current || !field || document.activeElement !== field) return;
    const [start, end] = wordAt(field.value, field.selectionStart);
    const select = () => field.setSelectionRange(start, end);
    event.preventDefault();
    select();
    // Chromium drops the selection on release when the first click landed in an earlier one.
    onRelease(() => window.setTimeout(select));
  }

  function onDraftChange(value: string) {
    draftEdited.current = true;
    setDraft(value);
    const now = Date.now();
    const ws = socket.current;
    if (value && !readOnlyRef.current && ws?.readyState === WebSocket.OPEN && now - typingSent.current >= TYPING_THROTTLE_MS) {
      typingSent.current = now;
      ws.send(JSON.stringify({ type: "typing" }));
    }
  }

  const send = useCallback(async (text: string, clientMessageId: string) => {
    const keyAtSend = keyRef.current;
    // Whoever sends goes to the newest message, also from older ones. Set before the request: the WebSocket frame may bring
    // the message before the HTTP answer (#519).
    atBottom.current = true;
    // Stored before the request: if the tab dies mid-flight the text and its key survive, as an uncertain result.
    savePending(accountId, keyAtSend, { clientMessageId, body: text, status: "uncertain", message: classifySend(null, null, null).message });
    setPending({ clientMessageId, body: text, status: "sending", failure: null });
    setAnnouncement("Wysyłanie wiadomości…");
    let response: Response | null = null;
    try {
      response = await fetch(`${apiBase}/messages/`, {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientMessageId, body: text, ...(conversationId ? { conversationId } : {}) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch { response = null; }
    // The live channel may have confirmed this message already, and the next one may be on its way: that one is not touched.
    const waiting = () => pendingRef.current?.clientMessageId === clientMessageId;
    if (response && (response.status === 200 || response.status === 201)) {
      const result = (await response.json().catch(() => null)) as { message?: ChatMessage; conversationId?: string } | null;
      // Success is the server's durable answer, never the click (C-F130).
      if (result?.message) receive(result.message, null);
      if (waiting()) { clearPending(accountId, keyAtSend); clearPending(accountId, keyRef.current); }
      // A closed panel writes nothing here: its draft may have been sent or changed since (#540). The next panel finds it.
      if (result?.conversationId) setConversationId(result.conversationId);
      if (waiting()) setPending(null);
      setAnnouncement("Wiadomość wysłana.");
      return;
    }
    const code = response ? ((await response.json().catch(() => null)) as { code?: string } | null)?.code ?? null : null;
    if (!waiting()) { setAnnouncement("Wiadomość wysłana."); return; } // only the answer was lost (#526)
    const failure = classifySend(response ? response.status : null, code, response?.headers.get("Retry-After") ?? null);
    if (code === "CHAT_ORGANIZATION_ARCHIVED") onArchivedRef.current?.();
    // Stored before the request; when it is gone, a newer panel has taken it over or the user has signed out (#540).
    if (loadPending(accountId, keyRef.current)?.clientMessageId === clientMessageId)
      savePending(accountId, keyRef.current, { clientMessageId, body: text, status: failure.kind, message: failure.message });
    setPending({ clientMessageId, body: text, status: failure.kind, failure });
    setAnnouncement(failure.message);
  }, [accountId, apiBase, conversationId, receive, setPending]);

  function submit() {
    if (readOnly) return;
    const text = draft.replace(/\r\n?/g, "\n");
    if (pending || !text.trim() || [...text].length > MAX_CODE_POINTS) return;
    setDraft("");
    void send(text, newClientUuid());
  }
  function retry() {
    if (retryBlocked) return;
    if (pending && pending.status !== "sending") void send(pending.body, pending.clientMessageId);
  }
  function editAgain() {
    if (!pending) return;
    // Only a definitive failure may be edited: the new text gets a new key, an uncertain one keeps its identity.
    draftEdited.current = true;
    setDraft((current) => (current ? `${pending.body}\n${current}` : pending.body));
    settle(keyRef.current);
    composer.current?.focus();
  }

  function discardPending() { settle(keyRef.current); }

  const ownRead = useMemo(() => readOwnIds(messages, readThrough), [messages, readThrough]);
  const overLimit = [...draft].length > MAX_CODE_POINTS;
  const nearLimit = [...draft].length > MAX_CODE_POINTS - 200;

  const dayHeaders = useMemo(() => {
    const headers = new Map<string, string>();
    let previous = "";
    for (const message of messages) {
      const label = day.format(new Date(message.createdAt));
      if (label !== previous) headers.set(message.id, label);
      previous = label;
    }
    return headers;
  }, [messages]);
  return (
    <section className={styles.chat} data-embedded={embedded || undefined} data-gap-error={gap === "error" || undefined} aria-labelledby="chat-title">
      {/* TEN-11: visible title on the company page; the inbox pane names the company in its own heading. */}
      <h2 id="chat-title" className={embedded ? styles.srOnly : styles.title}>Czat z {peerWith ?? peerLabel}</h2>
      <p className={styles.subtitle}>{subtitle ?? `${companyName} · kontakt z ${peerWith ?? peerLabel}`}</p>
      <div className={styles.status} role="status">
        {connection === "online" && <span><span className={styles.onlineDot} aria-hidden="true" />Online</span>}
        {connection === "connecting" && <span>Łączenie…</span>}
        {connection === "reconnecting" && <span><CircleAlert size={16} aria-hidden="true" /> Brak połączenia na żywo — łączymy ponownie. Wysłanie nadal działa, a tekst zostaje.</span>}
        {connection === "session-lost" && <span><CircleAlert size={16} aria-hidden="true" /> Sesja wygasła. <a href={loginHref}>Zaloguj się ponownie</a>; szkic zostaje na tym urządzeniu.</span>}
      </div>

      {gap === "error" && (
        // Pinned above the history (#411), outside the scrolling list and kept compact: its place does not depend on how much
        // room the history gets, so the action never needs a scroll. It has no role of its own: the one announcement is the
        // polite status region below (no duplicate role="alert").
        <div className={styles.pinnedAlert} data-testid="chat-gap-alert">
          <p><CircleAlert size={16} aria-hidden="true" /> <span>Nie udało się wczytać wiadomości z czasu rozłączenia. Nowsze pokażemy po uzupełnieniu.</span></p>
          <button type="button" className={styles.pinnedAlertAction} onClick={() => void catchUp()}>Spróbuj ponownie</button>
        </div>
      )}

      <div ref={list} className={styles.list} onScroll={onScroll} role="log" aria-label="Historia rozmowy" aria-live="polite" tabIndex={0}>
        {phase === "loading" && <p className={styles.note}>Wczytywanie rozmowy…</p>}
        {phase === "error" && (
          <Alert tone="error" title="Nie udało się wczytać rozmowy." action={{ label: "Spróbuj ponownie", onClick: () => void loadFirstPage() }}>
            Sprawdź połączenie. Szkic wiadomości zostaje w polu.
          </Alert>
        )}
        {phase === "ready" && olderCursor && (
          <Button variant="tertiary" loading={loadingOlder} loadingLabel="Wczytywanie" onClick={() => void loadOlder()}>
            Wcześniejsze wiadomości
          </Button>
        )}
        {phase === "ready" && messages.length === 0 && !pending && !gap && (
          <p className={styles.note}>{emptyText ?? `Brak wiadomości. Napisz do ${peerTo ?? peerLabel}, np. o rozliczeniu, domenie albo zmianie danych firmy.`}</p>
        )}
        {messages.map((message) => {
          const header = dayHeaders.get(message.id) ?? null;
          return (
            <div key={message.id}>
              {header && <p className={styles.day}>{header}</p>}
              <article className={styles.message} data-own={message.own || undefined} data-message-id={message.id}>
                <p className={styles.sender}>{message.own ? (ownLabel ?? companyName) : peerLabel}</p>
                <p className={styles.body}>{message.body}</p>
                <p className={styles.meta}>
                  <time dateTime={message.createdAt}>{time.format(new Date(message.createdAt))}</time>
                  {message.own && <span> • {ownRead.has(message.id) ? "Przeczytano" : "Wysłano"}</span>}
                </p>
              </article>
            </div>
          );
        })}
        {gap === "loading" && <p className={styles.note}>Wczytywanie wiadomości z czasu rozłączenia…</p>}
        {pending && (
          <article className={styles.message} data-own data-pending={pending.status}>
            <p className={styles.sender}>{ownLabel ?? companyName}</p>
            <p className={styles.body}>{pending.body}</p>
            <p className={styles.meta}>
              {pending.status === "sending" ? "Wysyłanie…" : pending.status === "uncertain" ? "Niepewny wynik wysyłki" : "Nie wysłano"}
            </p>
            {pending.failure && <p role="alert" className={styles.failure}>{pending.failure.message}</p>}
            {pending.status !== "sending" && readOnly && (
              <div className={styles.actions}>
                <Button size="sm" variant="secondary" onClick={discardPending}>Odrzuć niewysłaną wiadomość</Button>
              </div>
            )}
            {pending.status !== "sending" && !readOnly && (
              <div className={styles.actions}>
                <Button size="sm" onClick={retry} disabled={retryBlocked}>{retryBlocked ? "Poczekaj chwilę" : "Ponów wysyłkę"}</Button>
                {pending.status === "failed" && <Button size="sm" variant="secondary" onClick={editAgain}>Edytuj tekst</Button>}
              </div>
            )}
          </article>
        )}
        {peerTyping && <p className={styles.typing}>{peerLabel} pisze…</p>}
      </div>

      {newBelow > 0 && (
        <div className={styles.newMessagesAnchor}>
          <button type="button" className={styles.newMessages} onClick={showNew}>
            <ArrowDown size={16} aria-hidden="true" /> Nowe wiadomości ({newBelow})
          </button>
        </div>
      )}

      {readOnly ? (
        <Alert tone="info" title={`Firma ${companyName} jest zarchiwizowana.`}>
          Historia rozmowy jest dostępna, ale nie można pisać nowych wiadomości, dopóki firma nie zostanie przywrócona.
        </Alert>
      ) : (
      <form className={styles.composer} onMouseDown={onSecondPress} onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <label htmlFor="chat-composer" className={styles.srOnly}>Napisz wiadomość do {peerTo ?? peerLabel}</label>
        <textarea
          id="chat-composer" ref={composer} className={styles.textarea} rows={1} value={draft}
          placeholder="Napisz wiadomość…" aria-invalid={overLimit || undefined} aria-describedby="chat-composer-hint"
          onChange={(event) => onDraftChange(event.target.value)}
          // A press waits for its click, so the page does not move under the pointer.
          onFocus={(event) => { if (!event.currentTarget.matches(":active")) revealComposer(); }}
          onMouseDown={onFieldPress}
          onClick={onFieldClick}
          // After the menu is built for the clicked place, not under it.
          onContextMenu={() => requestAnimationFrame(revealComposer)}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } }}
        />
        <p id="chat-composer-hint" className={styles.hint}>
          {overLimit ? "Wiadomość może mieć najwyżej 4 000 znaków."
            : nearLimit ? `Zostało ${MAX_CODE_POINTS - [...draft].length} znaków.`
            : <>
              {`Szkic ${draftOwner ?? companyName} · odbiorca: ${peerLabel}`}
              <span className={styles.hintMore}>, zapisany na tym urządzeniu. Ctrl/⌘ + Enter wysyła. Bez załączników.</span>
            </>}
        </p>
        <Button type="submit" className={styles.send} icon={<Send size={16} aria-hidden="true" />}
          disabled={!draft.trim() || overLimit || pending !== null}>
          Wyślij
        </Button>
      </form>
      )}
      <div className={styles.srOnly} role="status" aria-live="polite">{announcement}</div>
    </section>
  );
}
