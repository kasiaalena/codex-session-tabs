'use strict';

// Loaded by explicit, reversible hooks in the installed Codex editor.
// Pass only panel identity and title controls, never prompts or credentials.
const vscode = require('vscode');
const { randomUUID } = require('node:crypto');
const entries = new WeakMap();
const disposedPanels = new WeakSet();
const controllers = new WeakMap();
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function bridgeError(key, fallback) {
  return Object.assign(new Error(fallback), { sessionTabsKey: key });
}

function freshPanelUri(uri) {
  // A native New Chat action must never reuse the resource of an older draft.
  // Restoring an already open resource still uses its original URI unchanged.
  return uri.path === '/extension/panel/new'
    ? uri.with({ query: `sessionTab=${randomUUID()}` }) : uri;
}

async function openFreshPanel(owner, webview, replaceCurrentEditor = false) {
  let result;
  try { result = await vscode.commands.executeCommand('codexSessionTabs.nativeNewPanel'); }
  catch { return false; } // Companion removed: retain the native fallback.
  if (!result?.handled) return false;
  if (result.opened && replaceCurrentEditor && webview) {
    const previous = owner.findPanelByWebview(webview);
    if (previous && owner.isPanelAlive(previous)) previous.dispose();
  }
  return true;
}

function controller(owner) {
  let value = controllers.get(owner);
  if (value) return value;
  const connection = owner.codexMcpConnection;
  const provider = `SessionTabsTitles-${randomUUID()}`;
  const pending = new Map();
  const subscription = connection.registerProvider(provider, {
    onNotification(notification) {
      const method = notification.method;
      const phase = ['turn/started', 'codex/event/task_started'].includes(method) ? 'started'
        : ['turn/completed', 'codex/event/task_complete'].includes(method) ? 'completed' : undefined;
      if (!phase) return;
      const params = notification.params || {};
      const id = params.threadId || params.conversationId;
      if (!UUID.test(id || '')) return;
      vscode.commands.executeCommand('codexSessionTabs.nativeActivity', {
        id, phase, turnId: params.turn?.id || params.turnId || params.id,
      }).then(undefined, () => {});
    },
    onResult(response) {
      const waiting = pending.get(String(response.id));
      if (!waiting) return;
      pending.delete(String(response.id));
      clearTimeout(waiting.timer);
      if (response.error) waiting.reject(response.error.message ? new Error(response.error.message)
        : bridgeError('error.renameFailed', 'Codex did not save the name.'));
      else waiting.resolve(response.result);
    },
  });
  owner.subscriptions.push(subscription, { dispose() {
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(bridgeError('error.editorStopped', 'The Codex editor has stopped.'));
    }
    pending.clear();
  } });
  value = {
    rename(id, name) {
      if (!UUID.test(id)) return Promise.reject(bridgeError('error.invalidId', 'Invalid conversation identifier.'));
      return new Promise((resolve, reject) => {
        const requestId = randomUUID();
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(bridgeError('error.renameTimeout', 'Codex did not respond to the rename request.'));
        }, 15000);
        pending.set(requestId, { resolve, reject, timer });
        try { connection.sendRequest(provider, requestId, 'thread/name/set', { threadId: id, name }); }
        catch (error) { pending.delete(requestId); clearTimeout(timer); reject(error); }
      });
    },
  };
  controllers.set(owner, value);
  return value;
}

async function attach(owner, panel, uri, initialId) {
  const key = uri.toString();
  const entry = { key, id: initialId, panel, disposed: false, rendererReady: false, subscriptions: [] };
  const webview = panel.webview;
  const originalIcon = panel.iconPath;
  controller(owner);
  entries.set(webview, entry);
  panel.onDidDispose(() => {
    entry.disposed = true;
    disposedPanels.add(panel);
    for (const subscription of entry.subscriptions) subscription.dispose();
    entries.delete(webview);
    vscode.commands.executeCommand('codexSessionTabs.nativeClosed', key).then(undefined, () => {});
  });
  try {
    const restored = await vscode.commands.executeCommand('codexSessionTabs.nativePanel', {
      key, id: initialId,
      setTitle(title) { if (!entry.disposed) panel.title = title; },
      getTitle() { return entry.disposed ? '' : panel.title; },
      getIcon() { return entry.disposed ? undefined : panel.iconPath; },
      isReady() { return !entry.disposed && entry.rendererReady && owner.editorPanels.get(panel)?.ready === true; },
      isVisible() { return !entry.disposed && panel.visible !== false && vscode.window.state?.focused !== false; },
      setUnread(unread, icons) { if (!entry.disposed) panel.iconPath = unread ? icons : originalIcon; },
      rename(id, name) { return controller(owner).rename(id, name); },
    });
    entry.companionManaged = restored != null && typeof restored === 'object';
    if (restored?.id && UUID.test(restored.id)) {
      entry.id = restored.id;
      // New-panel resources keep their own stable URI. Restore their actual
      // conversation before initializing the webview instead of a blank composer.
      if (!initialId) {
        const state = owner.editorPanels.get(panel);
        if (state) state.initialRoute = `/local/${restored.id}`;
      }
    }
  } catch {
    // Removing the companion extension leaves the original Codex editor usable.
  }
}

function nativeTitle(_owner, panel, title) {
  if (disposedPanels.has(panel)) return;
  const entry = entries.get(panel.webview);
  // The companion owns both automatic and explicit titles. A late native
  // preview must not replace a shortened label or a manual name.
  if (!entry?.companionManaged) panel.title = title;
}

function bindIdentity(entry, id) {
  if (!entry || entry.disposed || !UUID.test(id || '')) return;
  if (entry.id === id) return;
  const previous = entry.id;
  entry.id = id;
  vscode.commands.executeCommand('codexSessionTabs.nativeBind', { key: entry.key, id }).catch(() => {
    // Permit a later authoritative callback to retry a failed companion command.
    if (!entry.disposed && entry.id === id) entry.id = previous;
  });
}

function observeCallback(callback, observe) {
  return new Proxy(callback ?? (() => {}), {
    apply(original, receiver, args) {
      try { observe(...args); } catch { /* Auxiliary identity tracking never breaks native callbacks. */ }
      return Reflect.apply(original, receiver, args);
    },
    get(original, property) {
      if (property === 'dup' && typeof original.dup === 'function') {
        return () => observeCallback(original.dup(), observe);
      }
      const value = Reflect.get(original, property, original);
      return typeof value === 'function' ? value.bind(original) : value;
    },
  });
}

// Native hosted RPC bypasses the legacy mcp-request messages. The service below
// belongs to one webview; each open result supplies a fresh native RpcTarget.
// Never intercept the shared underlying conversation manager or decode raw RPC.
function hostedManagers(service, webview, RpcTarget) {
  const decorated = new WeakSet();
  const decorate = result => {
    const entry = entries.get(webview);
    const manager = result?.status === 'ready' && result.manager;
    if (!entry || entry.disposed || !manager || decorated.has(manager)) return result;
    decorated.add(manager);
    const epoch = (entry.hostedEpoch || 0) + 1;
    entry.hostedEpoch = epoch;
    let disposed = false, current;
    const alive = () => !disposed && !entry.disposed && entries.get(webview) === entry && entry.hostedEpoch === epoch;
    const previous = Object.getPrototypeOf(manager);
    const prototype = Object.create(previous);
    const start = manager.startConversation;
    Object.defineProperty(prototype, 'startConversation', { value: function (request, options, ...rest) {
      if (!options || typeof options !== 'object') return Reflect.apply(start, this, [request, options, ...rest]);
      const operation = { id: undefined, conflict: false };
      current = operation;
      const accept = id => {
        if (!alive() || current !== operation || operation.conflict || !UUID.test(id || '')) return;
        if ((operation.id && operation.id !== id) || (entry.id && entry.id !== id)) { operation.conflict = true; return; }
        operation.id = id;
        bindIdentity(entry, id);
      };
      const settled = result => { if (result?.status === 'created') accept(result.conversationId); };
      const wrapped = { ...options,
        afterConversationCreated: observeCallback(options.afterConversationCreated, accept),
        onFirstTurnReady: observeCallback(options.onFirstTurnReady, result => accept(result?.conversationId)),
        onSettled: observeCallback(options.onSettled, settled),
      };
      const result = Reflect.apply(start, this, [request, wrapped, ...rest]);
      // Observe without changing the returned promise, result or original error.
      if (result && typeof result.then === 'function') result.then(value => { try { settled(value); } catch {} }, () => {});
      else settled(result);
      return result;
    } });
    const dispose = manager[Symbol.dispose];
    if (typeof dispose === 'function') Object.defineProperty(prototype, Symbol.dispose, { value: function (...args) {
      disposed = true;
      return Reflect.apply(dispose, this, args);
    } });
    // RpcTarget instance properties are intentionally inaccessible over RPC.
    // A per-instance prototype preserves both RPC dispatch and native private fields.
    Object.setPrototypeOf(manager, prototype);
    return result;
  };
  return new class extends RpcTarget {
    openAccount(...args) { return Reflect.apply(service.openAccount, service, args); }
    open(...args) { return decorate(Reflect.apply(service.open, service, args)); }
    subscribe(host, callback) { return service.subscribe(host, observeCallback(callback, decorate)); }
  }();
}

function startupPhase(_owner, webview, phase) {
  const entry = entries.get(webview);
  if (entry && phase === 'renderer_ready') entry.rendererReady = true;
}

function initializePanel(owner, panel, initialize) {
  const entry = entries.get(panel.webview);
  if (!entry || panel.visible !== false) return initialize();
  // VS Code restores inactive editors without mounting their renderer. Finish
  // resolving the editor now, but create its HTML only when it is revealed.
  let started = false;
  const listener = panel.onDidChangeViewState(() => {
    if (started || entry.disposed || !panel.visible) return;
    started = true;
    listener.dispose();
    Promise.resolve().then(initialize).catch(error => {
      owner.logger?.error('Deferred Codex panel initialization failed', { safe: {}, sensitive: { error } });
    });
  });
  entry.subscriptions.push(listener);
}

function watchPanelStartup(webview, watchdog) {
  const entry = entries.get(webview);
  if (!entry) return watchdog.start();
  const update = () => {
    if (entry.disposed) return;
    if (entry.panel.visible !== false && vscode.window.state?.focused !== false) watchdog.start();
    else if (watchdog.timeout != null) {
      clearTimeout(watchdog.timeout);
      watchdog.timeout = undefined;
    }
  };
  entry.subscriptions.push(entry.panel.onDidChangeViewState(update), { dispose: () => watchdog.dispose() });
  if (vscode.window.onDidChangeWindowState) entry.subscriptions.push(vscode.window.onDidChangeWindowState(update));
  update();
}

function observe(_owner, webview, message) {
  if (message.type !== 'mcp-request') return;
  const request = message.request;
  // A user turn identifies its own panel unambiguously. History reads and
  // background prewarming must never relabel an unrelated conversation.
  if (!['turn/start', 'turn/steer', 'turn/addUserMessage'].includes(request?.method)) return;
  const id = request.params?.threadId;
  const entry = entries.get(webview);
  bindIdentity(entry, id);
}

module.exports = { hostedManagers, attach, observe, freshPanelUri, openFreshPanel, nativeTitle, startupPhase, initializePanel, watchPanelStartup };
