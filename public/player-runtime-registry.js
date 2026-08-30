// Owns the lifetime of the watch-page runtime across PJAX navigations.
(function () {
  'use strict';

  var generation = 0;
  var activeScope = null;
  var legacyValues = new Map();
  var installedFacades = new Set();

  function globalContextKey(name) {
    return 'global:' + name;
  }

  function installGlobalFacade(name) {
    if (installedFacades.has(name)) return true;
    var descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(window, name); } catch (error) {}
    if (descriptor && descriptor.configurable === false) return false;
    var initialValue;
    try { initialValue = window[name]; } catch (error) {}
    legacyValues.set(name, initialValue == null ? null : initialValue);
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: descriptor ? descriptor.enumerable : false,
        get: function () {
          var key = globalContextKey(name);
          if (activeScope && !activeScope.disposed && activeScope.context.has(key)) {
            return activeScope.context.get(key);
          }
          return legacyValues.has(name) ? legacyValues.get(name) : null;
        },
        set: function (value) {
          if (activeScope && !activeScope.disposed) {
            activeScope.globals.add(name);
            activeScope.context.set(globalContextKey(name), value);
          } else {
            legacyValues.set(name, value);
          }
        }
      });
      installedFacades.add(name);
      return true;
    } catch (error) {
      return false;
    }
  }

  function setScopedGlobal(scope, name, value) {
    if (scope.disposed || typeof name !== 'string' || !name) return value;
    scope.globals.add(name);
    if (installGlobalFacade(name)) scope.context.set(globalContextKey(name), value);
    else window[name] = value;
    return value;
  }

  function dispose(reason) {
    var scope = activeScope;
    if (!scope || scope.disposed) return false;
    scope.disposed = true;
    activeScope = null;

    for (var index = scope.cleanups.length - 1; index >= 0; index--) {
      try { scope.cleanups[index](reason || 'dispose'); } catch (error) {
        console.warn('[player-runtime] cleanup failed', error);
      }
    }
    scope.cleanups.length = 0;

    // Compatibility names are accessors over the active context. Clearing the
    // context therefore makes stale generations unreachable atomically.
    scope.globals.forEach(function (name) {
      legacyValues.set(name, null);
      if (!installedFacades.has(name)) {
        try { window[name] = null; } catch (error) {}
      }
    });
    scope.globals.clear();
    scope.context.clear();
    return true;
  }

  function begin(owner) {
    dispose('superseded');
    var scope = {
      owner: String(owner || 'watch-player'),
      generation: ++generation,
      disposed: false,
      cleanups: [],
      globals: new Set(),
      context: new Map()
    };
    activeScope = scope;

    return Object.freeze({
      generation: scope.generation,
      addCleanup: function (cleanup) {
        if (typeof cleanup !== 'function') return cleanup;
        if (scope.disposed) {
          try { cleanup('late-registration'); } catch (error) {}
          return cleanup;
        }
        scope.cleanups.push(cleanup);
        return cleanup;
      },
      ownGlobal: function (name) {
        if (!scope.disposed && typeof name === 'string' && name) {
          scope.globals.add(name);
          installGlobalFacade(name);
        }
        return window[name];
      },
      setGlobal: function (name, value) {
        return setScopedGlobal(scope, name, value);
      },
      provide: function (name, value) {
        if (!scope.disposed && typeof name === 'string' && name) scope.context.set(name, value);
        return value;
      },
      resolve: function (name) {
        return scope.context.get(name);
      },
      listen: function (target, eventName, listener, options) {
        if (!target || typeof target.addEventListener !== 'function'
          || typeof listener !== 'function') return listener;
        target.addEventListener(eventName, listener, options);
        this.addCleanup(function () {
          target.removeEventListener(eventName, listener, options);
        });
        return listener;
      },
      timeout: function (callback, delay) {
        var timer = setTimeout(callback, delay);
        this.addCleanup(function () { clearTimeout(timer); });
        return timer;
      },
      interval: function (callback, delay) {
        var timer = setInterval(callback, delay);
        this.addCleanup(function () { clearInterval(timer); });
        return timer;
      },
      idle: function (callback, options) {
        if (typeof window.requestIdleCallback !== 'function') {
          return this.timeout(callback, options && options.timeout || 100);
        }
        var idleId = window.requestIdleCallback(callback, options);
        this.addCleanup(function () {
          if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId);
        });
        return idleId;
      },
      abortController: function () {
        if (typeof AbortController === 'undefined') return null;
        var controller = new AbortController();
        this.addCleanup(function () { controller.abort(); });
        return controller;
      },
      isCurrent: function () {
        return activeScope === scope && !scope.disposed;
      },
      dispose: function (reason) {
        if (activeScope !== scope) return false;
        return dispose(reason);
      }
    });
  }

  window.PlayerRuntimeRegistry = Object.freeze({
    begin: begin,
    dispose: dispose,
    addCleanup: function (cleanup) {
      if (!activeScope || activeScope.disposed || typeof cleanup !== 'function') return false;
      activeScope.cleanups.push(cleanup);
      return true;
    },
    provide: function (name, value) {
      if (activeScope && !activeScope.disposed && typeof name === 'string' && name) {
        activeScope.context.set(name, value);
      }
      return value;
    },
    setGlobal: function (name, value) {
      if (!activeScope || activeScope.disposed || typeof name !== 'string' || !name) {
        if (typeof name === 'string' && name && installGlobalFacade(name)) legacyValues.set(name, value);
        else window[name] = value;
        return value;
      }
      return setScopedGlobal(activeScope, name, value);
    },
    resolve: function (name) {
      return activeScope && !activeScope.disposed ? activeScope.context.get(name) : undefined;
    },
    snapshot: function () {
      return activeScope ? {
        owner: activeScope.owner,
        generation: activeScope.generation,
        disposed: activeScope.disposed,
        cleanupCount: activeScope.cleanups.length,
        globalCount: activeScope.globals.size,
        contextCount: activeScope.context.size
      } : null;
    }
  });
})();
