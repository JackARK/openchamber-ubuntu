// macOS menu bar (status bar) controller.
//
// Surfaces a glanceable, always-visible view of OpenChamber's live state:
//  1. an aggregate activity indicator (idle / busy / error+retry) in the icon
//     title, rendered as a monochrome template image plus a text counter so it
//     adapts to light/dark menu bars (colour can't be shown in template mode);
//  2. pending approvals (permission + question requests) that block agents,
//     with inline Allow/Deny actions;
//  3. the list of active sessions with status + branch, click to focus;
//  4. quick actions (new session, show window, quit).
//
// The live state lives in the renderer (Zustand). It is pushed here over the
// existing IPC bridge via the `desktop_tray_update` command; this module owns
// only presentation. Tray clicks call back through `onAction`, which main.mjs
// routes to the renderer (focus-session, respond-permission, …) or handles
// natively (show-main-window, quit).

import { Tray, Menu, nativeImage, nativeTheme } from 'electron';

const MAX_SESSIONS = 8;
const MAX_APPROVALS = 10;

// English fallbacks for every tray menu label. The renderer pushes translated
// strings on every snapshot; if a label is missing (e.g. mid-startup before the
// React tree mounts) we fall back to these defaults so the tray menu stays
// usable. Keep these in sync with the `tray.*` keys in packages/ui/src/lib/i18n.
const ENGLISH_LABELS = {
  headerFallback: 'OpenChamber',
  sectionNeedsAttention: 'Needs your attention',
  permissionAllowOnce: 'Allow once',
  permissionAllowAlways: 'Allow always',
  permissionDeny: 'Deny',
  permissionOpenInApp: 'Open in app',
  sessionUntitledFallback: 'Untitled session',
  sessionSessionLabelFallback: 'Session',
  sessionPermissionFallback: 'Permission request',
  sessionQuestionFallback: 'Question',
  sectionSessions: 'Sessions',
  emptyNoActiveSessions: 'No active sessions',
  overflowMore: '{count} more…',
  usageModeRemaining: 'Remaining',
  usageModeUsed: 'Used',
  usageMenuLabel: 'Usage ({mode})',
  actionNewSession: 'New Session',
  actionNewMiniChat: 'New Mini Chat',
  actionShow: 'Show OpenChamber',
  actionQuit: 'Quit OpenChamber',
  tooltipNoSessions: 'OpenChamber — no active sessions',
  tooltipSessionCount: 'OpenChamber — {count} session',
  tooltipSessionCountPlural: 'OpenChamber — {count} sessions',
  tooltipAwaitingApproval: '{count} awaiting approval',
  tooltipWithErrors: '{count} with errors',
  tooltipWorking: '{count} working',
  tooltipUnread: '{count} unread',
  tooltipIdleSuffix: 'idle',
  titleDecisionNeeded: '◆ {count}',
  titleProblem: '▲ {count}',
};

// Pick the user-supplied label or fall back to the English default. String
// fields only — the renderer is responsible for filling in {count}/{mode}
// placeholders before pushing.
const L = (labels, key) => {
  if (labels && typeof labels === 'object') {
    const value = labels[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return ENGLISH_LABELS[key];
};

const formatTemplate = (template, params) => {
  if (!template || !params) return template;
  return template.replace(/\{([^{}]+)\}/g, (match, rawKey) => {
    const value = params[rawKey.trim()];
    return value === null || value === undefined ? match : String(value);
  });
};

const truncate = (value, max) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
};

// Which status icon key a session maps to. 'blank' (a transparent image)
// reserves the same left gutter for idle rows so every row aligns.
const statusIconKey = (session) => {
  if (session.status === 'busy') return 'busy';
  if (session.status === 'retry') return 'retry';
  if (session.hasError) return 'error';
  if (session.unseen > 0) return 'unseen';
  return 'blank';
};

const sessionLabel = (session, labels) => {
  // The status is a native left icon (the ✓ already signals unread), so the
  // label is just the session title.
  return truncate(session.title || L(labels, 'sessionUntitledFallback'), 40);
};

const approvalLabel = (approval, labels) => {
  const icon = approval.kind === 'permission' ? '⛔' : '❓';
  const who = truncate(approval.sessionTitle || L(labels, 'sessionSessionLabelFallback'), 24);
  const fallback = approval.kind === 'permission'
    ? L(labels, 'sessionPermissionFallback')
    : L(labels, 'sessionQuestionFallback');
  const what = truncate(approval.label || fallback, 34);
  return `${icon} ${who} — ${what}`;
};

// Text shown next to the icon — reserved for the two states where a precise
// count is actionable: pending approvals and errors. Busy and unread are
// conveyed by the icon itself (animated / filled faces), so they add no text.
// Glyphs come from the Geometric Shapes block so macOS renders them monochrome
// (not colour emoji) and tints them with the menu bar like the template icon.
const computeTitle = (counts, labels) => {
  if (counts.approvals > 0) {
    return formatTemplate(L(labels, 'titleDecisionNeeded'), { count: counts.approvals });
  }
  if (counts.error > 0) {
    return formatTemplate(L(labels, 'titleProblem'), { count: counts.error });
  }
  return '';
};

// Which icon variant to show. Busy work animates a "breathing" fill; unread
// (with nothing active) holds a static filled cube until the state clears;
// otherwise the plain outline.
const computeIconState = (counts) => {
  if (counts.busy > 0) return 'busy';
  if (counts.unseen > 0) return 'unseen';
  return 'idle';
};

const computeTooltip = (counts, sessionCount, labels) => {
  if (sessionCount === 0) return L(labels, 'tooltipNoSessions');
  const bits = [];
  if (counts.approvals > 0) bits.push(formatTemplate(L(labels, 'tooltipAwaitingApproval'), { count: counts.approvals }));
  if (counts.error > 0) bits.push(formatTemplate(L(labels, 'tooltipWithErrors'), { count: counts.error }));
  if (counts.busy > 0) bits.push(formatTemplate(L(labels, 'tooltipWorking'), { count: counts.busy }));
  if (counts.unseen > 0) bits.push(formatTemplate(L(labels, 'tooltipUnread'), { count: counts.unseen }));
  // Match the previous single-line layout: `OpenChamber — N session · idle, …`
  // so existing UX docs / tray screenshots stay accurate. The idlesuffix key
  // lets locales pick their own word (e.g. zh-CN uses '空闲'); if absent we
  // keep the prior English "idle".
  const idleSuffix = L(labels, 'tooltipIdleSuffix');
  const sessionWord = sessionCount === 1
    ? formatTemplate(L(labels, 'tooltipSessionCount'), { count: sessionCount })
    : formatTemplate(L(labels, 'tooltipSessionCountPlural'), { count: sessionCount });
  if (bits.length === 0) {
    return `${sessionWord} · ${idleSuffix}`;
  }
  return `${sessionWord} · ${bits.join(', ')}`;
};

// Frame cadence for the "breathing" busy animation. With the eased frame set
// (denser near the extremes) a slower tick reads as a calm, continuous glow
// rather than a snappy blink.
const ANIM_INTERVAL_MS = 75;

const toTemplateImage = (p) => {
  const image = nativeImage.createFromPath(p);
  image.setTemplateImage(true);
  return image;
};

// Accept two parallel icon sets — `darkAssets` (the original macOS template
// PNGs) and `lightAssets` (the same shapes with luminance inverted for dark
// desktop themes). The runtime picks one based on `nativeTheme.shouldUseDarkColors`
// and swaps when the system theme changes via `nativeTheme.on('updated', ...)`.
// macOS tints template images itself, so the choice is effectively a no-op
// there; on Linux (SNI/AppIndicator) no tinting happens and the explicit
// light set keeps the icon visible against a dark panel.
export const createTrayController = ({ darkAssets, lightAssets, onAction, onToggleWindow }) => {
  let tray = null;
  let lastTitle = null;

  // Build both icon sets up front so theme swaps don't have to re-read PNGs.
  const buildSet = (assets) => {
    if (!assets) return null;
    return {
      idle: toTemplateImage(assets.idleIconPath),
      unseen: toTemplateImage(assets.unseenIconPath),
      breath: assets.breathIconPaths.map(toTemplateImage),
      status: Object.fromEntries(
        Object.entries(assets.statusIconPaths || {}).map(([k, p]) => [k, toTemplateImage(p)]),
      ),
    };
  };
  const darkSet = buildSet(darkAssets);
  const lightSet = buildSet(lightAssets);
  // Mac can drop the light set entirely (template tinting renders it
  // identical to the dark one). Other platforms need both.
  const useDualSets = process.platform !== 'darwin' || Boolean(lightSet);

  let activeSet = (useDualSets && nativeTheme.shouldUseDarkColors && lightSet) ? lightSet : darkSet;
  let idleFrame = activeSet.idle;
  let unseenFrame = activeSet.unseen;
  let breathFrames = activeSet.breath;
  let statusIcons = activeSet.status;

  // Per-row status icons (template images, tinted + vertically centred by macOS).

  let iconState = null;
  let animTimer = null;
  let animIndex = 0;
  let animDir = 1;

  const stopAnim = () => {
    if (animTimer) {
      clearInterval(animTimer);
      animTimer = null;
    }
  };

  const startAnim = () => {
    if (animTimer || !tray || tray.isDestroyed?.()) return;
    animIndex = 0;
    animDir = 1;
    animTimer = setInterval(() => {
      if (!tray || tray.isDestroyed?.()) return;
      tray.setImage(breathFrames[animIndex] || idleFrame);
      // Ping-pong for a seamless, infinite in-and-out breath.
      animIndex += animDir;
      if (animIndex >= breathFrames.length - 1) { animIndex = breathFrames.length - 1; animDir = -1; }
      else if (animIndex <= 0) { animIndex = 0; animDir = 1; }
    }, ANIM_INTERVAL_MS);
  };

  const applyIconState = (nextState) => {
    if (nextState === iconState) return;
    iconState = nextState;
    if (!tray || tray.isDestroyed?.()) return;
    if (nextState === 'busy') {
      startAnim();
    } else if (nextState === 'unseen') {
      stopAnim();
      tray.setImage(unseenFrame);
    } else {
      stopAnim();
      tray.setImage(idleFrame);
    }
  };

  // Swap the active icon set when the system theme changes. We update the
  // refs that `applyIconState` / `startAnim` read, then re-apply the current
  // state to push the new image. The cached `lastSnapshot` re-pushes the
  // context menu so the status icons inside it pick up the new theme too.
  const themeListener = (() => {
    if (!useDualSets) return null;
    const handler = () => {
      const next = (lightSet && nativeTheme.shouldUseDarkColors) ? lightSet : darkSet;
      if (next === activeSet) return;
      activeSet = next;
      idleFrame = next.idle;
      unseenFrame = next.unseen;
      breathFrames = next.breath;
      statusIcons = next.status;
      // Re-apply the current visual state with the new frame.
      if (iconState === 'busy') {
        stopAnim();
        startAnim();
      } else if (iconState === 'unseen') {
        applyIconState('unseen');
      } else {
        applyIconState(iconState || 'idle');
      }
      if (tray && !tray.isDestroyed?.() && lastSnapshot) {
        tray.setContextMenu(buildMenu(lastSnapshot));
      }
    };
    nativeTheme.on('updated', handler);
    return handler;
  })();

  const ensureTray = () => {
    if (tray && !tray.isDestroyed?.()) return tray;
    tray = new Tray(idleFrame);
    tray.setIgnoreDoubleClickEvents(true);
    // On Linux/Windows the default left-click behaviour for a Tray with a
    // context menu is to open that menu (Linux DE-dependent). We override with
    // an explicit toggle so the icon works as a quick show/hide affordance —
    // the right-click context menu (set via setContextMenu above) still
    // surfaces the full menu including Show / Quit.
    if (process.platform !== 'darwin' && typeof onToggleWindow === 'function') {
      tray.on('click', () => {
        try {
          onToggleWindow();
        } catch (error) {
          // Swallow — a tray click should never crash the app.
        }
      });
    }
    return tray;
  };

  const buildMenu = (snapshot) => {
    const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    const approvals = Array.isArray(snapshot.approvals) ? snapshot.approvals : [];
    const labels = snapshot.labels;
    const header = typeof snapshot.instanceName === 'string' && snapshot.instanceName.trim()
      ? snapshot.instanceName.trim()
      : L(labels, 'headerFallback');

    const template = [
      { label: header, enabled: false },
      { type: 'separator' },
    ];

    if (approvals.length > 0) {
      template.push({ label: L(labels, 'sectionNeedsAttention'), enabled: false });
      const approvalItem = (approval) => {
        if (approval.kind === 'permission') {
          return {
            label: approvalLabel(approval, labels),
            submenu: [
              { label: L(labels, 'permissionAllowOnce'), click: () => onAction({ type: 'respond-permission', sessionId: approval.sessionId, id: approval.id, response: 'once' }) },
              { label: L(labels, 'permissionAllowAlways'), click: () => onAction({ type: 'respond-permission', sessionId: approval.sessionId, id: approval.id, response: 'always' }) },
              { type: 'separator' },
              { label: L(labels, 'permissionDeny'), click: () => onAction({ type: 'respond-permission', sessionId: approval.sessionId, id: approval.id, response: 'reject' }) },
              { type: 'separator' },
              { label: L(labels, 'permissionOpenInApp'), click: () => onAction({ type: 'focus-session', sessionId: approval.sessionId, directory: approval.directory || '' }) },
            ],
          };
        }
        return {
          label: approvalLabel(approval, labels),
          click: () => onAction({ type: 'focus-session', sessionId: approval.sessionId, directory: approval.directory || '' }),
        };
      };
      for (const approval of approvals.slice(0, MAX_APPROVALS)) {
        template.push(approvalItem(approval));
      }
      // SNI submenus on Linux/Windows are unreliable — most compositors don't
      // surface them in the right-click tray menu. Inline the overflow rows
      // there; macOS keeps the submenu because it works reliably on that
      // platform and gives a cleaner top-level menu.
      const approvalOverflow = approvals.slice(MAX_APPROVALS);
      if (approvalOverflow.length > 0) {
        if (process.platform === 'darwin') {
          template.push({
            label: formatTemplate(L(labels, 'overflowMore'), { count: approvalOverflow.length }),
            submenu: approvalOverflow.map(approvalItem),
          });
        } else {
          for (const approval of approvalOverflow) {
            template.push(approvalItem(approval));
          }
        }
      }
      template.push({ type: 'separator' });
    }

    const sessionItem = (session) => ({
      label: sessionLabel(session, labels),
      // Status icon on the left, centred across both lines; idle uses the blank
      // placeholder so every row keeps the same gutter.
      icon: statusIcons[statusIconKey(session)] || statusIcons.blank,
      // Secondary smaller line (macOS): project · branch.
      ...(session.subtitle ? { sublabel: truncate(session.subtitle, 48) } : {}),
      click: () => onAction({ type: 'focus-session', sessionId: session.id, directory: session.directory || '' }),
    });

    if (sessions.length > 0) {
      template.push({ label: L(labels, 'sectionSessions'), enabled: false });
      for (const session of sessions.slice(0, MAX_SESSIONS)) {
        template.push(sessionItem(session));
      }
      // See approvals overflow above: SNI submenus don't render on Linux/Windows
      // tray menus, so inline the rest there.
      const overflow = sessions.slice(MAX_SESSIONS);
      if (overflow.length > 0) {
        if (process.platform === 'darwin') {
          template.push({
            label: formatTemplate(L(labels, 'overflowMore'), { count: overflow.length }),
            submenu: overflow.map(sessionItem),
          });
        } else {
          for (const session of overflow) {
            template.push(sessionItem(session));
          }
        }
      }
    } else {
      template.push({ label: L(labels, 'emptyNoActiveSessions'), enabled: false });
    }

    // Usage submenu — only when the user has enabled providers for the dropdown
    // (same "configured to show" rule as the header/mobile); omitted otherwise.
    const usage = snapshot.usage && typeof snapshot.usage === 'object' ? snapshot.usage : null;
    const usageGroups = usage && Array.isArray(usage.groups) ? usage.groups : [];
    if (usageGroups.length > 0) {
      const modeLabel = usage.mode === 'remaining'
        ? L(labels, 'usageModeRemaining')
        : L(labels, 'usageModeUsed');
      const usageSubmenu = [];
      usageGroups.forEach((group, index) => {
        if (index > 0) usageSubmenu.push({ type: 'separator' });
        // Read-only info rows. NSMenu only offers greyed-out for non-clickable
        // items (no custom text contrast), so these render dimmed — at the mercy
        // of macOS's menu contrast choices. Provider flush, rows indented.
        usageSubmenu.push({ label: group.provider, enabled: false });
        if (group.status) {
          usageSubmenu.push({ label: `    ${truncate(group.status, 40)}`, enabled: false });
        }
        for (const row of (Array.isArray(group.rows) ? group.rows : [])) {
          usageSubmenu.push({ label: `    ${row.label}  —  ${row.value}`, enabled: false });
        }
      });
      template.push(
        { type: 'separator' },
        { label: formatTemplate(L(labels, 'usageMenuLabel'), { mode: modeLabel }), submenu: usageSubmenu },
      );
    }

    template.push(
      { type: 'separator' },
      { label: L(labels, 'actionNewSession'), click: () => onAction({ type: 'new-session' }) },
      { label: L(labels, 'actionNewMiniChat'), click: () => onAction({ type: 'new-mini-chat' }) },
      { label: L(labels, 'actionShow'), click: () => onAction({ type: 'show-main-window' }) },
      { type: 'separator' },
      { label: L(labels, 'actionQuit'), click: () => onAction({ type: 'quit' }) },
    );

    return Menu.buildFromTemplate(template);
  };

  // Cached so the theme-change handler can re-push the menu (the icons inside
  // it need the new theme's color too).
  let lastSnapshot = null;

  const update = (rawSnapshot) => {
    const snapshot = rawSnapshot && typeof rawSnapshot === 'object' ? rawSnapshot : {};
    const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    const approvals = Array.isArray(snapshot.approvals) ? snapshot.approvals : [];

    const counts = {
      busy: sessions.filter((s) => s.status === 'busy' || s.status === 'retry').length,
      error: sessions.filter((s) => s.hasError).length,
      approvals: approvals.length,
      unseen: sessions.reduce((sum, s) => sum + (Number.isFinite(s.unseen) ? s.unseen : 0), 0),
    };

    const widget = ensureTray();
    const title = computeTitle(counts, rawSnapshot.labels);
    if (title !== lastTitle) {
      widget.setTitle(title);
      lastTitle = title;
    }
    applyIconState(computeIconState(counts));
    widget.setToolTip(computeTooltip(counts, sessions.length, rawSnapshot.labels));
    widget.setContextMenu(buildMenu(rawSnapshot));
    lastSnapshot = rawSnapshot;
  };

  const destroy = () => {
    stopAnim();
    if (themeListener) {
      try { nativeTheme.off('updated', themeListener); } catch {}
    }
    if (tray && !tray.isDestroyed?.()) {
      tray.destroy();
    }
    tray = null;
    lastTitle = null;
    iconState = null;
    lastSnapshot = null;
  };

  return { update, destroy };
};
