const fs = require("fs");
const path = require("path");
const { getUfooPaths } = require("../../coordination/state/paths");
const { loadAgentsData, updateAgentsData } = require("../../coordination/state/agentsStore");
const { DeliveryQueue } = require("../../coordination/bus/deliveryQueue");
const Injector = require("../../coordination/bus/inject");
const { buildPromptInjectionText } = require("../../coordination/bus/promptEnvelope");
const { createTerminalAdapterRouter } = require("../terminal/adapterRouter");
const { normalizeQueueEnvelope } = require("../../coordination/bus/deliveryQueue");
const { writeActivityState } = require("../../agents/activity/activityStateWriter");
const { isPollLeaseActive } = require("../../coordination/bus/poll");
const { isListenerRecordActive } = require("../../coordination/bus/listenerLease");
const { recordHostAccepted } = require("../../coordination/bus/deliveryTracker");
const { subscriberToSafeName } = require("../../coordination/bus/utils");
const {
  CODEX_APP_SERVER_DELIVERY,
  deliverToCodexAppServer,
  isCodexAppServerDeliveryMeta,
  resolveCodexThreadId,
  retryCodexAppServerResume,
} = require("../../coordination/bus/codexAppServerDelivery");
const {
  hasWakeAccepted,
  isWakeMeta,
  markWakeAccepted,
  readWakeEndpoint,
  wakeSubscriber,
} = require("../../coordination/bus/wakeEndpoint");

function asState(value = "") {
  return String(value || "").trim().toLowerCase();
}

function isDeliverableActivityState(value = "") {
  const state = asState(value);
  return state === "idle" || state === "ready";
}

// Warn once a subscriber has been continuously gate-deferred for this long.
const DEFAULT_DEFER_WARN_AFTER_MS = 60 * 1000;
// Minimum interval between repeated defer/lock warnings for the same subscriber.
const DEFAULT_WARN_INTERVAL_MS = 60 * 1000;
// After this long stuck in waiting_input/blocked, deliver anyway (better a
// message in a stuck terminal than a lost one). Env UFOO_DELIVERY_BLOCKED_GRACE_MS overrides.
const DEFAULT_BLOCKED_GRACE_MS = 15 * 60 * 1000;
// A queued wrapper message must never be blocked indefinitely by stale
// activity state. Once the oldest injectable message has waited this long,
// bypass only the activity gate and attempt direct injection.
const DEFAULT_FORCE_DELIVERY_AFTER_MS = 5 * 60 * 1000;
const DEFAULT_FORCE_RETRY_BASE_MS = 5 * 1000;
const DEFAULT_FORCE_RETRY_MAX_MS = 60 * 1000;
// Warn when an inject lock is held longer than this (usually means a stuck inject).
const DEFAULT_LOCKED_WARN_AFTER_MS = 60 * 1000;

function positiveMs(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function readAgentsFile(agentsFile) {
  try {
    if (!agentsFile) return { agents: {} };
    const parsed = loadAgentsData(agentsFile);
    if (!parsed || typeof parsed !== "object") return { agents: {} };
    if (!parsed.agents || typeof parsed.agents !== "object") parsed.agents = {};
    return parsed;
  } catch {
    return { agents: {} };
  }
}

class DeliveryScheduler {
  constructor(projectRoot, options = {}) {
    this.projectRoot = projectRoot;
    this.paths = getUfooPaths(projectRoot);
    this.injector = options.injector || new Injector(this.paths.busDir, this.paths.agentsFile);
    this.queueFactory = typeof options.queueFactory === "function"
      ? options.queueFactory
      : (subscriber) => DeliveryQueue.forSubscriber(this.paths.busDir, subscriber);
    this.buildInjectionText = typeof options.buildInjectionText === "function"
      ? options.buildInjectionText
      : buildPromptInjectionText;
    this.readAgents = typeof options.readAgents === "function"
      ? options.readAgents
      : () => readAgentsFile(this.paths.agentsFile);
    this.emitDelivery = typeof options.emitDelivery === "function"
      ? options.emitDelivery
      : async () => {};
    this.markWorking = typeof options.markWorking === "function"
      ? options.markWorking
      : (subscriber) => {
        writeActivityState(this.paths.agentsFile, subscriber, "working", {
          force: true,
          detail: "inject",
        });
      };
    this.log = typeof options.log === "function" ? options.log : () => {};
    this.wakeFetch = typeof options.wakeFetch === "function" ? options.wakeFetch : global.fetch;
    this.wakeTimeoutMs = positiveMs(options.wakeTimeoutMs, 10000);
    this.deliverCodexAppServer = typeof options.deliverCodexAppServer === "function"
      ? options.deliverCodexAppServer
      : deliverToCodexAppServer;
    this.retryCodexResume = typeof options.retryCodexResume === "function"
      ? options.retryCodexResume
      : retryCodexAppServerResume;
    this.isPollLeaseActive = typeof options.isPollLeaseActive === "function"
      ? options.isPollLeaseActive
      : isPollLeaseActive;
    this.codexResumePending = new Map();
    this.updateAgentHealth = typeof options.updateAgentHealth === "function"
      ? options.updateAgentHealth
      : (subscriber, patch = {}) => {
        try {
          if (!this.paths.agentsFile) return;
          updateAgentsData(this.paths.agentsFile, (data) => {
            const meta = data.agents?.[subscriber];
            if (!meta) return false;
            Object.assign(meta, patch);
            return true;
          }, { source: "daemon.deliveryScheduler.health" });
        } catch {
          // best-effort diagnostic update
        }
      };
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.deferWarnAfterMs = positiveMs(options.deferWarnAfterMs, DEFAULT_DEFER_WARN_AFTER_MS);
    this.warnIntervalMs = positiveMs(options.warnIntervalMs, DEFAULT_WARN_INTERVAL_MS);
    this.blockedGraceMs = positiveMs(
      options.blockedGraceMs,
      positiveMs(Number(process.env.UFOO_DELIVERY_BLOCKED_GRACE_MS), DEFAULT_BLOCKED_GRACE_MS),
    );
    this.forceDeliveryAfterMs = positiveMs(
      options.forceDeliveryAfterMs,
      positiveMs(
        Number(process.env.UFOO_DELIVERY_FORCE_AFTER_MS),
        DEFAULT_FORCE_DELIVERY_AFTER_MS,
      ),
    );
    this.forceRetryBaseMs = positiveMs(options.forceRetryBaseMs, DEFAULT_FORCE_RETRY_BASE_MS);
    this.forceRetryMaxMs = positiveMs(options.forceRetryMaxMs, DEFAULT_FORCE_RETRY_MAX_MS);
    this.lockedWarnAfterMs = positiveMs(options.lockedWarnAfterMs, DEFAULT_LOCKED_WARN_AFTER_MS);
    this.intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? options.intervalMs
      : 1000;
    this.adapterRouter = options.adapterRouter || createTerminalAdapterRouter();
    this.locks = new Map();
    this.deferrals = new Map();
    this.blockedStateSeen = new Map();
    this.graceWarned = new Map();
    this.pendingSeen = new Map();
    this.forceWarned = new Set();
    this.forceRetries = new Map();
    this.timer = null;
    this.running = false;
  }

  pendingCount(subscriber) {
    try {
      const queue = this.queueFactory(subscriber);
      if (queue && typeof queue.readPending === "function") return queue.readPending().length;
    } catch {
      // logging must never break delivery
    }
    return "unknown";
  }

  noteDeferral(subscriber, reason) {
    const now = this.now();
    const prev = this.deferrals.get(subscriber);
    if (!prev || prev.reason !== reason) {
      // Log once per reason change instead of on every 1s tick.
      this.deferrals.set(subscriber, { reason, sinceMs: now, lastWarnAtMs: 0 });
      this.log(`delivery deferred subscriber=${subscriber} reason=${reason} pending=${this.pendingCount(subscriber)}`);
      return;
    }
    if (now - prev.sinceMs >= this.deferWarnAfterMs && now - prev.lastWarnAtMs >= this.warnIntervalMs) {
      prev.lastWarnAtMs = now;
      this.log(`WARN delivery still deferred subscriber=${subscriber} reason=${reason} pending=${this.pendingCount(subscriber)} deferred_ms=${now - prev.sinceMs}`);
    }
  }

  clearDeferral(subscriber) {
    this.deferrals.delete(subscriber);
  }

  noteGraceOverride(subscriber, activityState) {
    if (this.graceWarned.get(subscriber) === activityState) return;
    this.graceWarned.set(subscriber, activityState);
    this.log(`WARN delivery grace override subscriber=${subscriber} activity_state=${activityState} pending=${this.pendingCount(subscriber)} grace_ms=${this.blockedGraceMs} - agent stuck, delivering anyway`);
  }

  noteForceOverride(subscriber, activityState, pending) {
    const key = `${subscriber}:${pending.key}`;
    if (this.forceWarned.has(key)) return;
    this.forceWarned.add(key);
    this.log(`WARN delivery queue timeout override subscriber=${subscriber} activity_state=${activityState || "unknown"} seq=${pending.seq || 0} waited_ms=${pending.waitedMs} force_after_ms=${this.forceDeliveryAfterMs} - injecting despite stale activity gate`);
  }

  noteLocked(subscriber, lock) {
    const now = this.now();
    const lockedMs = now - lock.sinceMs;
    if (lockedMs >= this.lockedWarnAfterMs && now - lock.lastWarnAtMs >= this.warnIntervalMs) {
      lock.lastWarnAtMs = now;
      this.log(`WARN delivery lock held subscriber=${subscriber} locked_ms=${lockedMs} pending=${this.pendingCount(subscriber)} - previous inject may be stuck, daemon restart may be required`);
    }
  }

  getAgentMeta(subscriber) {
    const data = this.readAgents() || { agents: {} };
    const agents = data.agents && typeof data.agents === "object" ? data.agents : {};
    return {
      agents,
      meta: agents[subscriber] || null,
    };
  }

  readPendingEvents(queue) {
    try {
      return queue && typeof queue.readPending === "function"
        ? queue.readPending().filter(Boolean)
        : [];
    } catch {
      return [];
    }
  }

  eventNeedsIdleGate(event) {
    if (!event) return true;
    const envelope = normalizeQueueEnvelope(event);
    const delivery = envelope.delivery || {};
    return delivery.mode === "inject" && delivery.gate === "idle";
  }

  hasActiveWaitLease(subscriber, meta = null) {
    try {
      const targetMeta = meta || this.getAgentMeta(subscriber).meta;
      if (targetMeta && isListenerRecordActive(targetMeta.listener, targetMeta, this.now())) {
        return true;
      }
      const pidFile = path.join(
        this.paths.busDir,
        "pids",
        `poll-${subscriberToSafeName(subscriber)}.pid`
      );
      return this.isPollLeaseActive(pidFile);
    } catch {
      return false;
    }
  }

  shouldDeliver(subscriber, options = {}) {
    const { meta } = this.getAgentMeta(subscriber);
    if (!meta || meta.status === "inactive") {
      return { ok: false, reason: "missing_or_inactive" };
    }
    if (isWakeMeta(meta)) {
      return { ok: true, reason: "wake" };
    }
    if (meta.mcp_bridge === true) {
      if (isCodexAppServerDeliveryMeta(meta)) {
        if (this.hasActiveWaitLease(subscriber, meta)) {
          return { ok: false, reason: "wait_for_message_active" };
        }
        return meta.native_delivery_ready === true
          ? { ok: true, reason: "native_receiver" }
          : { ok: false, reason: "native_not_ready" };
      }
      return { ok: false, reason: "external_receive" };
    }
    // Startup confirmation is a transport gate, not a stale activity sample.
    // Even immediate messages and queue-age overrides must wait for the host.
    if (meta.launcher_ready === false) {
      return { ok: false, reason: "launcher_not_ready" };
    }
    if (meta.native_delivery) {
      // The provider queues work while busy. PTY activity snapshots must not
      // gate a native receive, including messages waiting for the next turn.
      return meta.native_delivery_ready === true
        ? { ok: true, reason: "native_receiver" }
        : { ok: false, reason: "native_not_ready" };
    }
    const launchMode = String(meta.launch_mode || "").trim();
    const adapter = this.adapterRouter.getAdapter({ launchMode, agentId: subscriber, meta });
    if (!adapter.capabilities.supportsNotifierInjector) {
      return { ok: false, reason: launchMode ? "unsupported_launch_mode" : "missing_launch_mode" };
    }
    if (options.requireIdle === false) {
      return { ok: true, reason: "deliverable" };
    }
    const activityState = asState(meta.activity_state);
    if (!isDeliverableActivityState(activityState)) {
      if (activityState === "waiting_input" || activityState === "blocked") {
        const sinceMs = this.resolveBlockedStateSinceMs(subscriber, meta, activityState);
        if (this.now() - sinceMs >= this.blockedGraceMs) {
          return { ok: true, reason: "deliverable", graceOverride: activityState };
        }
      } else {
        this.blockedStateSeen.delete(subscriber);
      }
      return {
        ok: false,
        reason: activityState || "unknown_activity_state",
        activityBlocked: true,
      };
    }
    this.blockedStateSeen.delete(subscriber);
    return { ok: true, reason: "deliverable" };
  }

  // Prefer meta.activity_since (written on state change); fall back to the
  // first time this scheduler observed the state when the field is missing.
  resolveBlockedStateSinceMs(subscriber, meta, activityState) {
    const parsed = Date.parse(meta && meta.activity_since != null ? String(meta.activity_since) : "");
    if (Number.isFinite(parsed)) return parsed;
    const seen = this.blockedStateSeen.get(subscriber);
    if (seen && seen.state === activityState) return seen.sinceMs;
    const now = this.now();
    this.blockedStateSeen.set(subscriber, { state: activityState, sinceMs: now });
    return now;
  }

  pendingEventKey(event = {}) {
    const seq = Number(event.seq);
    if (Number.isFinite(seq) && seq > 0) return `seq:${seq}`;
    return `event:${JSON.stringify(event)}`;
  }

  clearPendingTracking(subscriber, event = null) {
    const tracked = this.pendingSeen.get(subscriber);
    const key = event ? this.pendingEventKey(event) : tracked?.key;
    if (key) {
      const trackingKey = `${subscriber}:${key}`;
      this.forceWarned.delete(trackingKey);
      this.forceRetries.delete(trackingKey);
    }
    if (!event || !tracked || tracked.key === key) {
      this.pendingSeen.delete(subscriber);
    }
  }

  clearTrackedKey(subscriber, key) {
    if (!key) return;
    const trackingKey = `${subscriber}:${key}`;
    this.forceWarned.delete(trackingKey);
    this.forceRetries.delete(trackingKey);
  }

  noteForceFailure(subscriber, pending) {
    if (!pending || !pending.key) return;
    const key = `${subscriber}:${pending.key}`;
    const previous = this.forceRetries.get(key);
    const attempts = previous ? previous.attempts + 1 : 1;
    const delayMs = Math.min(
      this.forceRetryMaxMs,
      this.forceRetryBaseMs * (2 ** Math.max(0, attempts - 1)),
    );
    this.forceRetries.set(key, {
      attempts,
      nextAtMs: this.now() + delayMs,
    });
    this.log(`WARN forced delivery inject failed subscriber=${subscriber} seq=${pending.seq || 0} retry_in_ms=${delayMs} attempt=${attempts}`);
  }

  resolvePendingWait(subscriber, queue, eventOverride = null) {
    let event = eventOverride;
    if (!event) {
      try {
        const pending = queue && typeof queue.readPending === "function"
          ? queue.readPending()
          : [];
        event = pending.find((item) => {
          const envelope = normalizeQueueEnvelope(item || {});
          return envelope.event === "message"
            && envelope.delivery
            && envelope.delivery.mode === "inject";
        }) || null;
      } catch {
        event = null;
      }
    }
    if (!event) {
      this.clearPendingTracking(subscriber);
      return null;
    }

    const key = this.pendingEventKey(event);
    const timestampMs = Date.parse(String(event.timestamp || ""));
    const existing = this.pendingSeen.get(subscriber);
    if (existing && existing.key !== key) {
      this.clearTrackedKey(subscriber, existing.key);
    }
    const sinceMs = Number.isFinite(timestampMs) && timestampMs <= this.now()
      ? timestampMs
      : (existing && existing.key === key ? existing.sinceMs : this.now());
    this.pendingSeen.set(subscriber, { key, sinceMs });
    return {
      key,
      seq: Number.isFinite(Number(event.seq)) ? Number(event.seq) : 0,
      sinceMs,
      waitedMs: Math.max(0, this.now() - sinceMs),
    };
  }

  resolveGate(subscriber, queue, eventOverride = null) {
    const event = eventOverride || this.readPendingEvents(queue)[0] || null;
    const gate = this.shouldDeliver(subscriber, {
      requireIdle: this.eventNeedsIdleGate(event),
    });
    if (gate.ok || !gate.activityBlocked) return gate;
    const pending = this.resolvePendingWait(subscriber, queue, event);
    if (!pending || pending.waitedMs < this.forceDeliveryAfterMs) return gate;
    const retry = this.forceRetries.get(`${subscriber}:${pending.key}`);
    if (retry && this.now() < retry.nextAtMs) {
      return {
        ok: false,
        reason: "force_retry_backoff",
        retryAtMs: retry.nextAtMs,
      };
    }
    this.noteForceOverride(subscriber, gate.reason, pending);
    return {
      ok: true,
      reason: "queue_timeout_override",
      forceOverride: gate.reason,
      pending,
    };
  }

  async deliverWake(subscriber) {
    const queue = this.queueFactory(subscriber);
    const pending = this.readPendingEvents(queue).filter((event) => (
      event
      && event.event === "message"
      && event.data
      && typeof event.data.message === "string"
    ));
    const next = pending[0];
    if (!next || hasWakeAccepted(this.projectRoot, subscriber, next.seq)) {
      return { ok: true, delivered: 0, reason: "wake_waiting_ack" };
    }
    const endpoint = readWakeEndpoint(this.projectRoot, subscriber);
    if (!endpoint) {
      return { ok: false, delivered: 0, reason: "wake_endpoint_missing" };
    }
    const claim = queue.claimNext((event) => Number(event && event.seq) === Number(next.seq));
    if (!claim) return { ok: true, delivered: 0, reason: "empty" };
    try {
      const result = await wakeSubscriber(endpoint, {
        source: "ufoo",
        project_root: this.projectRoot,
        subscriber,
        seq: Number(next.seq) || 0,
        publisher: next.publisher || "",
        message: next.data.message,
      }, this.wakeFetch, { timeoutMs: this.wakeTimeoutMs });
      if (!result.accepted) {
        queue.restoreClaim(claim);
        this.log(`wake not accepted subscriber=${subscriber} seq=${next.seq} status=${result.status}`);
        return { ok: false, delivered: 0, reason: "wake_not_accepted", status: result.status };
      }
      markWakeAccepted(this.projectRoot, subscriber, next.seq);
      queue.restoreClaim(claim);
      return { ok: true, delivered: 0, woken: true, seq: Number(next.seq) || 0 };
    } catch (err) {
      queue.restoreClaim(claim);
      const message = err && err.message ? err.message : String(err || "wake failed");
      this.log(`wake failed subscriber=${subscriber} seq=${next.seq}`);
      return { ok: false, delivered: 0, reason: "wake_failed", error: message };
    }
  }

  async deliverSubscriber(subscriber) {
    if (!subscriber) return { ok: false, delivered: 0, reason: "missing_subscriber" };
    if (this.locks.has(subscriber)) {
      this.noteLocked(subscriber, this.locks.get(subscriber));
      return { ok: true, delivered: 0, deferred: true, reason: "locked" };
    }

    this.locks.set(subscriber, { sinceMs: this.now(), lastWarnAtMs: 0 });
    try {
      const queue = this.queueFactory(subscriber);
      const transportGate = this.shouldDeliver(subscriber, { requireIdle: false });
      if (transportGate.reason === "wake") {
        return await this.deliverWake(subscriber);
      }
      if (!transportGate.ok) {
        this.noteDeferral(subscriber, transportGate.reason);
        return { ok: true, delivered: 0, deferred: true, reason: transportGate.reason };
      }

      const pendingEvents = this.readPendingEvents(queue);
      let selectedEvent = pendingEvents[0] || null;
      let gate = this.resolveGate(subscriber, queue, selectedEvent);
      if (!gate.ok) {
        // A queued item must not head-of-line block a later immediate message.
        // This also lets explicit immediate delivery ignore stale/incorrect
        // activity snapshots, notably Grok Build's current working state.
        const bypassEvent = pendingEvents.find((event) => !this.eventNeedsIdleGate(event));
        if (bypassEvent && bypassEvent !== selectedEvent) {
          selectedEvent = bypassEvent;
          gate = this.resolveGate(subscriber, queue, selectedEvent);
        }
      }
      if (!gate.ok) {
        this.noteDeferral(subscriber, gate.reason);
        return { ok: true, delivered: 0, deferred: true, reason: gate.reason };
      }
      if (gate.graceOverride) {
        this.noteGraceOverride(subscriber, gate.graceOverride);
      } else {
        this.graceWarned.delete(subscriber);
      }
      const selectedMeta = this.getAgentMeta(subscriber).meta;
      if (selectedEvent && selectedMeta?.native_delivery && selectedMeta.native_delivery !== CODEX_APP_SERVER_DELIVERY) {
        const receipt = require("../../coordination/bus/nativeReceipts").readNativeReceipt(
          this.projectRoot, subscriber, `${subscriber}:${this.pendingEventKey(selectedEvent)}`
        );
        if (receipt && ["unknown", "inflight"].includes(receipt.state)) {
          this.noteDeferral(subscriber, "native_outcome_unknown");
          return { ok: true, delivered: 0, deferred: true, reason: "native_outcome_unknown", receipt_id: receipt.id };
        }
      }
      this.clearDeferral(subscriber);

      const selectedKey = selectedEvent ? this.pendingEventKey(selectedEvent) : "";
      const claim = queue.claimNext(selectedKey
        ? (event) => this.pendingEventKey(event) === selectedKey
        : undefined);
      if (!claim) {
        if (pendingEvents.length === 0) this.clearPendingTracking(subscriber);
        return { ok: true, delivered: 0, reason: "empty" };
      }

      const evt = claim.event;
      const envelope = normalizeQueueEnvelope(evt || {});
      const delivery = envelope.delivery || {};
      if (delivery.mode !== "inject") {
        queue.completeClaim(claim);
        return { ok: true, delivered: 0, skipped: true, reason: "unsupported_delivery_mode" };
      }
      if (!envelope || envelope.event !== "message" || !envelope.data || typeof envelope.data.message !== "string") {
        queue.completeClaim(claim);
        return { ok: true, delivered: 0, skipped: true, reason: "unsupported_event" };
      }

      if (delivery.gate === "idle") {
        const secondGate = this.resolveGate(subscriber, queue, evt);
        if (!secondGate.ok) {
          this.noteDeferral(subscriber, secondGate.reason);
          queue.restoreClaim(claim);
          return { ok: true, delivered: 0, deferred: true, reason: secondGate.reason };
        }
        if (secondGate.graceOverride) this.noteGraceOverride(subscriber, secondGate.graceOverride);
        if (secondGate.forceOverride && !gate.forceOverride) {
          gate.forceOverride = secondGate.forceOverride;
          gate.pending = secondGate.pending;
        }
      }

      const { agents } = this.getAgentMeta(subscriber);
      const targetMeta = agents[subscriber];
      const injectionText = this.buildInjectionText(envelope, subscriber, agents);
      try {
        if (isCodexAppServerDeliveryMeta(targetMeta)) {
          // Re-check active listener lease right before submitting to narrow the race window.
          if (this.hasActiveWaitLease(subscriber, targetMeta)) {
            queue.restoreClaim(claim);
            this.noteDeferral(subscriber, "wait_for_message_active");
            return { ok: true, delivered: 0, deferred: true, reason: "wait_for_message_active" };
          }
          const codexResult = await this.deliverCodexAppServer({
            projectRoot: this.projectRoot,
            subscriber,
            threadId: resolveCodexThreadId(targetMeta),
            command: injectionText,
            deliveryId: `${subscriber}:${this.pendingEventKey(evt)}`,
            through_seq: Number(evt.seq) || undefined,
          });
          // Once the Codex host accepted the queued message, complete the local
          // transport claim so retries never duplicate thread/queue/add.
          queue.completeClaim(claim);
          this.clearPendingTracking(subscriber, evt);

          const wakeState = codexResult && codexResult.wake_state
            ? codexResult.wake_state
            : (codexResult && (codexResult.resumed === true || codexResult.alreadyActive === true || codexResult.reconciled === "turn_present")
              ? (codexResult.reconciled === "turn_present" ? "executed" : "resume_requested")
              : "resume_failed");
          const resumeFailed = wakeState === "resume_failed";
          const resumeError = String(codexResult?.resumeError || "Codex thread/resume failed");

          try {
            recordHostAccepted(this.projectRoot, subscriber, Number(evt.seq) || 0, {
              wakeState,
              resumeError: resumeFailed ? resumeError : "",
              nowMs: this.now(),
            });
          } catch {
            // delivery tracking must never break scheduling
          }

          if (resumeFailed) {
            this.codexResumePending.set(subscriber, {
              threadId: resolveCodexThreadId(targetMeta),
              clientMessageId: String(codexResult?.client_message_id || ""),
              seq: Number(evt.seq) || 0,
              attempts: 1,
              nextRetryAtMs: this.now() + this.forceRetryBaseMs,
              lastError: resumeError,
            });
            this.updateAgentHealth(subscriber, {
              native_delivery_resume_failed: true,
              native_delivery_diagnostic: resumeError,
              native_delivery_checked_at: new Date(this.now()).toISOString(),
            });
            this.log(`WARN codex_app_server queued message but resume failed subscriber=${subscriber} seq=${evt.seq || 0} error=${resumeError}`);
            try {
              await this.emitDelivery({
                subscriber,
                event: envelope,
                status: "resume_failed",
                host_accepted: true,
                resumed: false,
                wake_state: "resume_failed",
                error: resumeError,
              });
            } catch (error) {
              this.log(`delivery observer failed after codex resume failure: ${error.message}`);
            }
            // Do NOT markWorking or claim delivered:1 when resume failed.
            return {
              ok: false,
              delivered: 0,
              host_accepted: true,
              resumed: false,
              wake_state: "resume_failed",
              reason: "codex_resume_failed",
              error: resumeError,
              event: envelope,
            };
          }

          this.codexResumePending.delete(subscriber);
          this.updateAgentHealth(subscriber, {
            native_delivery_ready: true,
            native_delivery_resume_failed: false,
            native_delivery_diagnostic: "",
            native_delivery_checked_at: new Date(this.now()).toISOString(),
          });
          // Never forge activity_state="working" via markWorking() for Codex App
          // Server: resume_requested confirms host queue + resume RPC, not actual
          // task start. Execution start comes from real turn/report evidence.
          try {
            await this.emitDelivery({
              subscriber,
              event: envelope,
              status: "ok",
              host_accepted: true,
              wake_state: wakeState,
            });
          } catch (error) {
            this.log(`delivery observer failed after confirmed codex handoff: ${error.message}`);
          }
          return {
            ok: true,
            delivered: 1,
            host_accepted: true,
            wake_state: wakeState,
            event: envelope,
          };
        } else if (targetMeta?.native_delivery) {
          await this.injector.inject(subscriber, injectionText, {
            deliveryId: `${subscriber}:${this.pendingEventKey(evt)}`,
            through_seq: Number(evt.seq) || undefined,
          });
        } else await this.injector.inject(subscriber, injectionText);
        queue.completeClaim(claim);
        this.clearPendingTracking(subscriber, evt);
        // Close the idle gate immediately. PTY ActivityDetector will refresh
        // working from output, then quiet-window back to idle; without this
        // stamp a second pending message can slip through on the next tick
        // before any Codex stdout arrives.
        try {
          this.markWorking(subscriber);
        } catch {
          // activity stamp must never undo a successful inject
        }
        try { await this.emitDelivery({
          subscriber,
          event: envelope,
          status: "ok",
        }); } catch (error) { this.log(`delivery observer failed after confirmed inject: ${error.message}`); }
        return { ok: true, delivered: 1, event: envelope };
      } catch (err) {
        queue.restoreClaim(claim);
        if (isCodexAppServerDeliveryMeta(targetMeta) && err && err.code === "native_not_ready") {
          this.updateAgentHealth(subscriber, {
            native_delivery_ready: false,
            native_delivery_diagnostic: String(err.message || "Codex app-server unavailable"),
            native_delivery_checked_at: new Date(this.now()).toISOString(),
          });
        }
        if (gate.forceOverride) this.noteForceFailure(subscriber, gate.pending);
        try { await this.emitDelivery({
          subscriber,
          event: envelope,
          status: "error",
          error: err && err.message ? err.message : String(err || "inject failed"),
          errorCode: err && err.code || "",
        }); } catch (error) { this.log(`delivery observer failed: ${error.message}`); }
        return {
          ok: false,
          delivered: 0,
          reason: "inject_failed",
          error: err && err.message ? err.message : String(err || "inject failed"),
        };
      }
    } finally {
      this.locks.delete(subscriber);
    }
  }

  async deliverTargets(targets = []) {
    const unique = Array.from(new Set((Array.isArray(targets) ? targets : [targets]).filter(Boolean)));
    const results = [];
    for (const subscriber of unique) {
      // eslint-disable-next-line no-await-in-loop
      results.push(await this.deliverSubscriber(subscriber));
    }
    return results;
  }

  listPendingSubscribers() {
    const data = this.readAgents() || { agents: {} };
    const agents = data.agents && typeof data.agents === "object" ? data.agents : {};
    const subscribers = [];
    const pendingSubscribers = new Set();
    for (const [subscriber, meta] of Object.entries(agents)) {
      if (!meta || meta.status === "inactive") {
        this.clearPendingTracking(subscriber);
        continue;
      }
      // MCP-registered Agents own their receive path through wait_for_message
      // or an explicitly armed CLI poll, unless they explicitly opted into
      // active native delivery (for example, Codex app-server thread binding).
      if (meta.mcp_bridge === true && !isCodexAppServerDeliveryMeta(meta)) {
        this.clearPendingTracking(subscriber);
        continue;
      }
      const queue = this.queueFactory(subscriber);
      let pending = [];
      try {
        pending = queue.readPending();
      } catch {
        continue;
      }
      if (pending.length > 0) {
        subscribers.push(subscriber);
        pendingSubscribers.add(subscriber);
      } else {
        this.clearPendingTracking(subscriber);
      }
    }
    for (const subscriber of this.pendingSeen.keys()) {
      if (!pendingSubscribers.has(subscriber)) this.clearPendingTracking(subscriber);
    }
    return subscribers;
  }

  async recoverPendingCodexResumes() {
    const now = this.now();
    for (const [subscriber, entry] of Array.from(this.codexResumePending.entries())) {
      if (now < entry.nextRetryAtMs) continue;
      const { meta } = this.getAgentMeta(subscriber);
      if (!meta || meta.status === "inactive" || !isCodexAppServerDeliveryMeta(meta)) {
        this.codexResumePending.delete(subscriber);
        continue;
      }
      try {
        // Retry ONLY thread/resume (or state check) — never re-submit thread/queue/add.
        // eslint-disable-next-line no-await-in-loop
        const result = await this.retryCodexResume({
          threadId: entry.threadId,
          clientMessageId: entry.clientMessageId,
        });
        if (result && result.ok && result.wake_state !== "resume_failed") {
          this.codexResumePending.delete(subscriber);
          try {
            recordHostAccepted(this.projectRoot, subscriber, entry.seq, {
              wakeState: result.wake_state || "resume_requested",
              nowMs: this.now(),
            });
          } catch {
            // ignore
          }
          this.updateAgentHealth(subscriber, {
            native_delivery_ready: true,
            native_delivery_resume_failed: false,
            native_delivery_diagnostic: "",
            native_delivery_checked_at: new Date(this.now()).toISOString(),
          });
        } else {
          entry.attempts += 1;
          const delay = Math.min(this.forceRetryMaxMs, this.forceRetryBaseMs * (2 ** Math.min(entry.attempts - 1, 5)));
          entry.nextRetryAtMs = this.now() + delay;
          entry.lastError = String(result?.resumeError || "codex_resume_failed");
        }
      } catch (err) {
        entry.attempts += 1;
        const delay = Math.min(this.forceRetryMaxMs, this.forceRetryBaseMs * (2 ** Math.min(entry.attempts - 1, 5)));
        entry.nextRetryAtMs = this.now() + delay;
        entry.lastError = err && err.message ? err.message : String(err || "resume retry failed");
      }
    }
  }

  async tick() {
    await this.recoverPendingCodexResumes();
    const subscribers = this.listPendingSubscribers();
    return this.deliverTargets(subscribers);
  }

  start() {
    if (this.running) return;
    this.running = true;
    const run = () => {
      this.tick().catch((err) => {
        try {
          this.log(`delivery scheduler tick failed: ${err && err.message ? err.message : String(err)}`);
        } catch {
          // A full project volume must not take down the controller.
        }
      });
    };
    run();
    this.timer = setInterval(run, this.intervalMs);
    if (this.timer && typeof this.timer.unref === "function") this.timer.unref();
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = {
  DeliveryScheduler,
  isDeliverableActivityState,
};
