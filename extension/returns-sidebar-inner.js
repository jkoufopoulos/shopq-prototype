/**
 * Reclaim Sidebar
 * Displays returnable purchases and their return windows
 *
 * Uses GET_VISIBLE_ORDERS for a unified purchase list sorted by urgency.
 * Triggers ENRICH_ORDER on detail view open.
 * Supports SET_MERCHANT_RULE for unknown deadlines.
 */

// =============================================================================
// NAMESPACE — all mutable state and overridable config live here.
// Enables future file splits (extracted modules access window.ReclaimSidebar).
// =============================================================================

window.ReclaimSidebar = {
  config: {
    DATE_REFRESH_INTERVAL_MS: 60000,
    TOAST_DURATION_MS: 3000,
    TOAST_FADEOUT_MS: 300,
    EXPIRING_SOON_DAYS: 7,
    CRITICAL_DAYS: 3,
    GMAIL_ACCOUNT_INDEX: '0',
  },
  state: {
    visibleOrders: [],
    returnedOrders: [],
    currentDetailOrder: null,
    isEnriching: false,
    hasCompletedFirstScan: false,
    ordersLoaded: false, // true once the sidebar's own RECLAIM_ORDERS_DATA response has landed
    pendingSizingEvent: null, // a 'sizing'-phase scan-progress event received before ordersLoaded
    demoMode: false,
    expiredAccordionOpen: false,
    returnedAccordionOpen: false,
    isEditingDate: false,
    pendingScanToast: null, // deferred toast data from scan complete (shown after orders load)
    scanError: null, // why the last scan failed, if there are no orders to show instead
    scanNotice: null, // set while the last scan left emails unchecked, see describeIncompleteScan()
    largeInboxNoticeActive: false, // true while the big ticking-timer notice (not just the footer bar) is showing
    // Onboarding
    onboardingCompleted: true, // assume true; flipped to false after async storage check
    onboardingWizardStep: 0,   // 0=inactive, 1-4=wizard steps
    wizardPending: false,      // first scan is over: start the wizard once the orders are on screen
  },
  timers: {
    dateRefreshInterval: null,
  },
};


// =============================================================================
// DEMO MODE — masks PII (order IDs) for screen recordings
// Toggle via DevTools console in the sidebar iframe: toggleDemoMode()
// =============================================================================

const _demoMaskCache = new Map();

function maskOrderId(value) {
  if (!value) return value;
  if (_demoMaskCache.has(value)) return _demoMaskCache.get(value);
  const masked = value.replace(/[A-Za-z0-9]/g, (ch) => {
    if (ch >= '0' && ch <= '9') return String(Math.floor(Math.random() * 10));
    const base = ch >= 'a' ? 'a'.charCodeAt(0) : 'A'.charCodeAt(0);
    return String.fromCharCode(base + Math.floor(Math.random() * 26));
  });
  _demoMaskCache.set(value, masked);
  return masked;
}

window.toggleDemoMode = function () {
  ReclaimSidebar.state.demoMode = !ReclaimSidebar.state.demoMode;
  ReclaimSidebar.state.currentDetailOrder = null;
  _demoMaskCache.clear();
  renderListView();
  console.log(
    `%c[Reclaim] Demo mode ${ReclaimSidebar.state.demoMode ? 'ON — order IDs masked' : 'OFF — real data'}`,
    'color: #7c3aed; font-weight: bold'
  );
};

function startDateRefreshTimer() {
  if (ReclaimSidebar.timers.dateRefreshInterval) return;
  ReclaimSidebar.timers.dateRefreshInterval = setInterval(() => {
    if (ReclaimSidebar.state.visibleOrders.length > 0) {
      renderListView();
    }
  }, ReclaimSidebar.config.DATE_REFRESH_INTERVAL_MS);
}

function stopDateRefreshTimer() {
  if (ReclaimSidebar.timers.dateRefreshInterval) {
    clearInterval(ReclaimSidebar.timers.dateRefreshInterval);
    ReclaimSidebar.timers.dateRefreshInterval = null;
  }
}

// =============================================================================
// ACTIVITY RECORD — for the popup's "Copy report" button
// =============================================================================

watchForProblems('panel');

/** Note what is on screen, so that a report can tell a blank panel from an empty list. */
function noteWhatIsShown() {
  const has = (selector) => !!listView.querySelector(selector);
  const { active, expired } = getOrdersByStatus();
  let view = 'empty';
  if (has('.retry-btn')) view = 'error';
  else if (has('.onboarding-scan')) view = 'scanning';
  else if (has('.loading')) view = 'loading';
  else if (ReclaimSidebar.state.visibleOrders.length > 0) view = 'orders';

  recordPanel({
    view,
    active: active.length,
    expired: expired.length,
    returned: ReclaimSidebar.state.returnedOrders.length,
    width: window.innerWidth,
    height: window.innerHeight,
  });
}

// =============================================================================
// THEME TOGGLE
// =============================================================================

async function updateThemeToggle() {
  const btn = document.getElementById('theme-toggle-btn');
  if (!btn) return;
  const state = await getThemeToggleState();
  btn.innerHTML = state.icon;
  btn.title = state.label;
}

// =============================================================================
// DOM ELEMENTS
// =============================================================================

const listView = document.getElementById('list-view');
const detailView = document.getElementById('detail-view');
const backBtn = document.getElementById('back-btn');
const closeBtn = document.getElementById('close-btn');
const refreshBtn = document.getElementById('refresh-btn');
const refreshStatus = document.getElementById('refresh-status');
// hideExpiredBtn removed - using accordion instead

// Every view is drawn by replacing the content of the list.
new MutationObserver(noteWhatIsShown).observe(listView, { childList: true });

// =============================================================================
// UTILITIES
// =============================================================================

// =============================================================================
// TOAST NOTIFICATIONS
// =============================================================================

/**
 * Show a toast notification
 * @param {string} message - Message to display
 * @param {string} type - 'success' | 'error' | 'info'
 * @param {number} duration - Duration in ms (default 3000)
 */
function showToast(message, type = 'info', duration = ReclaimSidebar.config.TOAST_DURATION_MS) {
  // Remove any existing toast
  const existing = document.querySelector('.toast-notification');
  if (existing) existing.remove();

  const TOAST_ICONS = {
    success: '<svg viewBox="0 0 18 18" fill="none"><circle cx="9" cy="9" r="9" fill="currentColor" opacity="0.12"/><path d="M5.5 9.5L7.5 11.5L12.5 6.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    error: '<svg viewBox="0 0 18 18" fill="none"><circle cx="9" cy="9" r="9" fill="currentColor" opacity="0.12"/><path d="M6.5 6.5L11.5 11.5M11.5 6.5L6.5 11.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
    info: '<svg viewBox="0 0 18 18" fill="none"><circle cx="9" cy="9" r="9" fill="currentColor" opacity="0.12"/><path d="M9 8V12M9 6.5V6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  };

  const toast = document.createElement('div');
  toast.className = `toast-notification toast-${type}`;

  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  icon.innerHTML = TOAST_ICONS[type] || TOAST_ICONS.info;

  const msg = document.createElement('span');
  msg.className = 'toast-message';
  msg.textContent = message;

  toast.appendChild(icon);
  toast.appendChild(msg);
  document.body.appendChild(toast);

  // Trigger animation
  requestAnimationFrame(() => {
    toast.classList.add('show');
  });

  // Auto-dismiss
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), ReclaimSidebar.config.TOAST_FADEOUT_MS);
  }, duration);
}

/**
 * Show a confirmation dialog
 * @param {string} title - Dialog title
 * @param {string} message - Dialog message
 * @param {Function} onConfirm - Callback when confirmed
 * @param {Function} [onCancel] - Optional callback when cancelled
 */
function showConfirmDialog(title, message, onConfirm, onCancel) {
  // Remove any existing dialog
  const existing = document.querySelector('.confirm-dialog-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.className = 'confirm-dialog-overlay';
  overlay.innerHTML = `
    <div class="confirm-dialog">
      <div class="confirm-dialog-title">${escapeHtml(title)}</div>
      <div class="confirm-dialog-message">${escapeHtml(message)}</div>
      <div class="confirm-dialog-actions">
        <button class="confirm-dialog-btn cancel">Cancel</button>
        <button class="confirm-dialog-btn confirm">Confirm</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  // Handle clicks
  overlay.querySelector('.confirm-dialog-btn.cancel').addEventListener('click', () => {
    overlay.remove();
    if (onCancel) onCancel();
  });

  overlay.querySelector('.confirm-dialog-btn.confirm').addEventListener('click', () => {
    overlay.remove();
    onConfirm();
  });

  // Close on overlay click
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      overlay.remove();
      if (onCancel) onCancel();
    }
  });
}

/**
 * Escape HTML to prevent XSS attacks (SEC-001)
 * @param {string} text - Untrusted text to escape
 * @returns {string} HTML-safe string
 */
function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  const div = document.createElement('div');
  div.textContent = String(text);
  return div.innerHTML;
}

// getDaysUntil() and parseCalendarDate() are provided by modules/shared/utils.js

// =============================================================================
// RENDERING
// =============================================================================

/**
 * Separate orders into active and expired
 */
function getOrdersByStatus() {
  const active = [];
  const expired = [];

  for (const order of ReclaimSidebar.state.visibleOrders) {
    const daysUntil = getDaysUntil(order.return_by_date);
    if (daysUntil !== null && daysUntil < 0) {
      expired.push(order);
    } else {
      active.push(order);
    }
  }

  return { active, expired };
}

/**
 * Toggle expired accordion
 */
function toggleExpiredAccordion() {
  ReclaimSidebar.state.expiredAccordionOpen = !ReclaimSidebar.state.expiredAccordionOpen;
  renderListView();
}

/**
 * Toggle returned accordion
 */
function toggleReturnedAccordion() {
  ReclaimSidebar.state.returnedAccordionOpen = !ReclaimSidebar.state.returnedAccordionOpen;
  renderListView();
}

/**
 * Undo marking an order as returned (set back to active)
 */
function undoReturnOrder(orderKey) {
  window.parent.postMessage({
    type: 'RECLAIM_UPDATE_ORDER_STATUS',
    order_key: orderKey,
    status: 'active'
  }, '*');
  showToast('Moved back to active returns', 'success');

  // Refresh both lists to update UI immediately
  fetchReturns();
  window.parent.postMessage({ type: 'RECLAIM_GET_RETURNED_ORDERS' }, '*');
}

/**
 * Render the returns list view — active orders + expired accordion
 */
function renderListView() {
  // Guard: don't overwrite scanning animation during onboarding
  if (!ReclaimSidebar.state.onboardingCompleted && !ReclaimSidebar.state.hasCompletedFirstScan) {
    return;
  }

  const { active, expired } = getOrdersByStatus();

  // Empty state - no orders at all
  if (ReclaimSidebar.state.visibleOrders.length === 0) {
    if (ReclaimSidebar.state.scanError) {
      writeErrorView(ReclaimSidebar.state.scanError);
    } else if (!ReclaimSidebar.state.hasCompletedFirstScan) {
      listView.innerHTML = `
        <div class="empty-state">
          <div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg></div>
          <p><strong>Finding return windows...</strong></p>
          <p style="font-size: 13px;">Scanning your emails for recent purchases.</p>
        </div>
      `;
    } else {
      const { scanNotice } = ReclaimSidebar.state;
      listView.innerHTML = `
        <div class="empty-state">
          <div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg></div>
          <p><strong>${scanNotice ? 'Nothing found yet' : 'No returns to track'}</strong></p>
          <p style="font-size: 13px;">${scanNotice || "When you make purchases, they'll appear here with their return deadlines."}</p>
        </div>
      `;
    }
    return;
  }

  let html = '';

  // Render returned accordion at the TOP if there are returned orders
  if (ReclaimSidebar.state.returnedOrders.length > 0) {
    const chevronIcon = ReclaimSidebar.state.returnedAccordionOpen
      ? `<svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20"><path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20"><path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z"/></svg>`;

    html += `
      <div class="returned-accordion">
        <button class="returned-accordion-header" id="returned-accordion-toggle">
          <span class="returned-accordion-title">
            <span class="returned-icon">✓</span>
            Returned (${ReclaimSidebar.state.returnedOrders.length})
          </span>
          ${chevronIcon}
        </button>
        ${ReclaimSidebar.state.returnedAccordionOpen ? `
          <div class="returned-accordion-content">
            ${ReclaimSidebar.state.returnedOrders.map(o => renderOrderCard(o, true)).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }

  // Render expired accordion if there are expired orders
  if (expired.length > 0) {
    const chevronIcon = ReclaimSidebar.state.expiredAccordionOpen
      ? `<svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20"><path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20"><path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z"/></svg>`;

    html += `
      <div class="expired-accordion">
        <button class="expired-accordion-header" id="expired-accordion-toggle">
          <span class="expired-accordion-title">
            <span class="expired-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="15" height="15"><path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg></span>
            Expired (${expired.length})
          </span>
          ${chevronIcon}
        </button>
        ${ReclaimSidebar.state.expiredAccordionOpen ? `
          <div class="expired-accordion-content">
            ${expired.map(o => renderOrderCard(o)).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }

  // Render active orders below the accordions
  if (active.length > 0) {
    html += active.map(o => renderOrderCard(o)).join('');
  } else if (expired.length > 0 || ReclaimSidebar.state.returnedOrders.length > 0) {
    // Only expired/returned orders exist
    html += `
      <div class="empty-state" style="padding: 24px 20px;">
        <div class="icon">✓</div>
        <p><strong>All caught up!</strong></p>
        <p style="font-size: 13px;">No active return windows.</p>
      </div>
    `;
  }

  listView.innerHTML = html;

  // Add accordion toggle handlers
  document.getElementById('expired-accordion-toggle')?.addEventListener('click', toggleExpiredAccordion);
  document.getElementById('returned-accordion-toggle')?.addEventListener('click', toggleReturnedAccordion);

  // Add click handlers to cards
  listView.querySelectorAll('.return-card').forEach(card => {
    card.addEventListener('click', (e) => {
      // Don't navigate if clicking dismiss or undo button
      if (e.target.closest('.dismiss-btn') || e.target.closest('.undo-btn')) return;
      const orderKey = card.dataset.id;
      const isReturned = card.dataset.returned === 'true';

      // Find order in appropriate list
      let order = ReclaimSidebar.state.visibleOrders.find(o => o.order_key === orderKey);
      if (!order && isReturned) {
        order = ReclaimSidebar.state.returnedOrders.find(o => o.order_key === orderKey);
      }

      if (order) {
        showDetailView(order);
      }
    });
  });

  // Add dismiss button handlers
  listView.querySelectorAll('.dismiss-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const orderKey = btn.dataset.id;
      dismissOrder(orderKey);
    });
  });

  // Add undo button handlers (for returned orders)
  listView.querySelectorAll('.undo-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const orderKey = btn.dataset.id;
      undoReturnOrder(orderKey);
    });
  });

}

/**
 * Render a single order card — urgency always derived from days remaining
 * @param {Object} order - The order object
 * @param {boolean} isReturned - Whether this is a returned order (shows undo button)
 */
function renderOrderCard(order, isReturned = false) {
  const daysUntil = getDaysUntil(order.return_by_date);
  const isExpiring = daysUntil !== null && daysUntil <= ReclaimSidebar.config.EXPIRING_SOON_DAYS && daysUntil >= 0;
  const isCritical = daysUntil !== null && daysUntil <= ReclaimSidebar.config.CRITICAL_DAYS && daysUntil >= 0;
  const isExpired = daysUntil !== null && daysUntil < 0;

  let dateText = 'No deadline';
  let dateClass = '';
  let urgentBadge = '';
  let urgencyClass = 'safe';

  if (order.return_by_date) {
    if (daysUntil < 0) {
      dateText = 'Expired';
      dateClass = 'urgent';
      urgencyClass = 'critical';
      urgentBadge = '<span class="urgent-badge critical">Expired</span>';
    } else if (daysUntil === 0) {
      dateText = 'Due today!';
      dateClass = 'urgent';
      urgencyClass = 'critical';
      urgentBadge = '<span class="urgent-badge critical">Today!</span>';
    } else if (daysUntil <= ReclaimSidebar.config.CRITICAL_DAYS) {
      dateText = `${daysUntil} day${daysUntil === 1 ? '' : 's'} left`;
      dateClass = 'urgent';
      urgencyClass = 'critical';
      urgentBadge = `<span class="urgent-badge critical">${daysUntil} day${daysUntil === 1 ? '' : 's'} left</span>`;
    } else if (daysUntil <= ReclaimSidebar.config.EXPIRING_SOON_DAYS) {
      dateText = `${daysUntil} days left`;
      dateClass = '';
      urgencyClass = 'expiring';
      urgentBadge = `<span class="urgent-badge warning">${daysUntil} days left</span>`;
    } else {
      const dueDate = parseCalendarDate(order.return_by_date);
      dateText = `Due ${dueDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
      urgencyClass = 'safe';
    }
  } else if (order.deadline_confidence === 'unknown') {
    dateText = 'Deadline unknown';
    dateClass = '';
  }

  let cardClass = isCritical ? 'critical' : (isExpiring ? 'expiring' : '');
  if (isExpired) cardClass += ' expired';

  // Once a return is expired or returned, "% of window elapsed" stops
  // meaning anything — show a flat, muted, fully-filled bar (a settled
  // state) instead of a proportional fill that invites "why isn't this
  // 100% if it's expired?" when the underlying date math doesn't line up
  // exactly with the day-granularity expiry check above.
  const isSettled = isExpired || isReturned;
  const barClass = isSettled ? 'settled' : urgencyClass;
  let barPercent = 100;
  if (!isSettled) {
    // Progress bar: how much of the return window has already elapsed.
    // Falls back to a 30-day-window heuristic when purchase_date is missing.
    barPercent = 50;
    if (order.purchase_date && order.return_by_date) {
      const purchaseMs = new Date(order.purchase_date).getTime();
      const dueMs = new Date(order.return_by_date).getTime();
      const totalMs = dueMs - purchaseMs;
      if (totalMs > 0) {
        barPercent = Math.max(4, Math.min(100, ((Date.now() - purchaseMs) / totalMs) * 100));
      }
    } else if (daysUntil !== null && daysUntil >= 0) {
      barPercent = Math.max(4, Math.min(100, 100 - (daysUntil / 30) * 100));
    }
  }

  // Merchant names sometimes come back wrapped in literal quotes from
  // extraction (e.g. `"Amazon.com"`) — skip leading punctuation so the
  // avatar shows a real letter instead of a stray quote mark.
  const avatarInitial = (order.merchant_display_name || '').match(/[A-Za-z0-9]/)?.[0]?.toUpperCase() || '?';

  // Icons for buttons
  const trashIcon = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>`;
  const undoIcon = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/></svg>`;

  // For returned orders, show both undo and dismiss buttons; otherwise just dismiss
  const actionButtons = isReturned
    ? `<button class="undo-btn" data-id="${escapeHtml(order.order_key)}" title="Undo - move back to active">${undoIcon}</button>
       <button class="dismiss-btn" data-id="${escapeHtml(order.order_key)}" title="Delete">${trashIcon}</button>`
    : `<button class="dismiss-btn" data-id="${escapeHtml(order.order_key)}" title="Not a purchase / Dismiss">${trashIcon}</button>`;

  // For returned orders, show "Returned" badge
  const statusBadge = isReturned ? '<span class="returned-badge">Returned</span>' : '';

  return `
    <div class="return-card ${cardClass} ${isReturned ? 'returned' : ''}" data-id="${escapeHtml(order.order_key)}" data-returned="${isReturned}">
      <div class="merchant-avatar ${isSettled ? 'settled' : urgencyClass}">${escapeHtml(avatarInitial)}</div>
      <div class="card-body">
        <div class="card-header">
          <span class="merchant">${escapeHtml(order.merchant_display_name)}</span>
          ${statusBadge || urgentBadge}
        </div>
        <div class="item-summary">${escapeHtml(order.item_summary)}</div>
        ${isSettled ? '' : `<div class="progress-bar"><div class="progress-bar-fill ${barClass}" style="width:${barPercent}%"></div></div>`}
        <div class="card-footer">
          <span class="return-date ${dateClass}">${dateText}</span>
          <div class="card-actions">${actionButtons}</div>
        </div>
      </div>
    </div>
  `;
}

/**
 * Show the detail view for an order (v0.6.2 Order model)
 */
function showDetailView(order) {
  ReclaimSidebar.state.currentDetailOrder = order;

  // Check if enrichment needed
  const needsEnrichment = order.deadline_confidence === 'unknown' || !order.return_by_date;

  // Trigger enrichment if needed
  if (needsEnrichment && !ReclaimSidebar.state.isEnriching) {
    enrichOrder(order.order_key);
  }

  renderDetailView(order, needsEnrichment);

  // Show detail view, hide list view
  listView.classList.add('hidden');
  detailView.classList.add('active');
  backBtn.classList.remove('hidden');
}

/**
 * Render enriching state in detail view
 */
function renderEnrichingState() {
  if (!ReclaimSidebar.state.currentDetailOrder) return;

  const enrichSection = document.getElementById('enrich-section');
  if (enrichSection) {
    enrichSection.innerHTML = `
      <div class="enrich-section enrich-section--loading">
        <div class="spinner" style="margin: 0 auto 8px;"></div>
        <div class="enrich-text">Checking return policy...</div>
      </div>
    `;
  }
}

/**
 * Render the detail view content
 */
function renderDetailView(order, needsEnrichment) {
  const daysUntil = getDaysUntil(order.return_by_date);
  let deadlineDate = 'No deadline set';
  let daysLeftText = '';
  let deadlineClass = '';

  if (order.return_by_date) {
    deadlineDate = parseCalendarDate(order.return_by_date).toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'short',
      day: 'numeric'
    });

    if (daysUntil !== null) {
      if (daysUntil < 0) {
        daysLeftText = '(Expired)';
        deadlineClass = 'urgent';
      } else if (daysUntil === 0) {
        daysLeftText = '(Today!)';
        deadlineClass = 'urgent';
      } else if (daysUntil === 1) {
        daysLeftText = '(1 day left)';
        deadlineClass = daysUntil <= ReclaimSidebar.config.CRITICAL_DAYS ? 'urgent' : '';
      } else {
        daysLeftText = `(${daysUntil} days left)`;
        deadlineClass = daysUntil <= ReclaimSidebar.config.CRITICAL_DAYS ? 'urgent' : '';
      }
    }
  }

  // Icons
  const externalLinkIcon = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 19H5V5h7V3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/></svg>`;
  const editIcon = `<svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;

  // Determine deadline basis text (what date the deadline is calculated from)
  // Only show for estimated deadlines - exact deadlines from email need no explanation
  let deadlineBasisText = '';
  if (order.return_by_date && order.deadline_confidence === 'estimated') {
    if (order.delivery_date) {
      deadlineBasisText = 'Estimated based on delivery date';
    } else if (order.estimated_delivery_date) {
      deadlineBasisText = 'Estimated based on expected delivery';
    } else if (order.ship_date) {
      deadlineBasisText = 'Estimated based on ship date';
    } else if (order.purchase_date) {
      deadlineBasisText = 'Estimated based on purchase date';
    }
  }
  // No text for 'exact' - the date speaks for itself

  // Build editable return date section
  const currentDateValue = order.return_by_date ? order.return_by_date.split('T')[0] : '';
  const dateEditSection = ReclaimSidebar.state.isEditingDate ? `
    <div class="date-edit-container">
      <input type="date" id="return-date-input"
             value="${currentDateValue}"
             class="date-input">
      <div class="date-error" id="date-error"></div>
      <div class="date-edit-actions">
        <button class="date-save-btn" id="save-date-btn">Save</button>
        <button class="date-cancel-btn" id="cancel-date-btn">Cancel</button>
      </div>
    </div>
  ` : `
    <div class="date-display-container">
      <div class="detail-value large ${deadlineClass}">
        ${deadlineDate}${daysLeftText ? `<span class="days-left">${daysLeftText}</span>` : ''}
      </div>
      <button class="edit-date-btn" id="edit-date-btn" title="Edit return date">
        ${editIcon}
      </button>
    </div>
    ${deadlineBasisText ? `<div class="deadline-basis">${deadlineBasisText}</div>` : ''}
  `;

  // Build order info card
  let orderInfoCard = '';
  if (order.order_id || order.purchase_date) {
    orderInfoCard = `
      <div class="order-info-card">
        ${order.order_id ? `
        <div class="order-info-item">
          <span class="order-info-label">Order ID</span>
          <span class="order-info-value">${escapeHtml(ReclaimSidebar.state.demoMode ? maskOrderId(order.order_id) : order.order_id)}</span>
        </div>
        ` : ''}
        ${order.purchase_date ? `
        <div class="order-info-item">
          <span class="order-info-label">Date</span>
          <span class="order-info-value">${new Date(order.purchase_date).toLocaleDateString()}</span>
        </div>
        ` : ''}
      </div>
    `;
  }

  // Build enrichment section (for unknown deadlines)
  let enrichSection = '';
  if (needsEnrichment && !ReclaimSidebar.state.isEditingDate) {
    if (ReclaimSidebar.state.isEnriching) {
      enrichSection = `
        <div id="enrich-section" class="enrich-section enrich-section--loading">
          <div class="spinner" style="margin: 0 auto 8px;"></div>
          <div class="enrich-text">Checking return policy...</div>
        </div>
      `;
    } else {
      enrichSection = `
        <div id="enrich-section" class="enrich-section enrich-section--not-found">
          <div class="enrich-text">No return deadline found</div>
          <button id="set-rule-btn" class="action-btn secondary" style="width: auto; padding: 10px 20px;">
            Set Return Window
          </button>
        </div>
      `;
    }
  }

  detailView.innerHTML = `
    <div class="detail-header">
      <div class="detail-merchant">${escapeHtml(order.merchant_display_name)}</div>
      <div class="detail-item">${escapeHtml(order.item_summary)}</div>
      ${order.source_email_ids && order.source_email_ids.length > 0 ? `
      <a href="https://mail.google.com/mail/u/${ReclaimSidebar.config.GMAIL_ACCOUNT_INDEX}/#inbox/${encodeURIComponent(order.source_email_ids[0])}"
         target="_top"
         class="detail-email-link">
        View Order Email ${externalLinkIcon}
      </a>
      ` : ''}
    </div>

    <div class="detail-section">
      <div class="detail-label">Return By</div>
      ${dateEditSection}
    </div>

    ${enrichSection}
    ${orderInfoCard}

    ${order.order_status === 'active' ? `
    <div class="detail-actions">
      <button class="action-btn secondary" id="mark-returned-btn">
        Mark as Returned
      </button>
      <button class="action-btn tertiary" id="dismiss-order-btn">
        Dismiss (Not an Order)
      </button>
    </div>
    ` : ''}
    ${order.order_status === 'returned' ? `
    <div class="detail-actions">
      <button class="action-btn secondary" id="mark-active-btn">
        Mark as Active
      </button>
    </div>
    ` : ''}
  `;

  // Add action handlers
  const markReturnedBtn = document.getElementById('mark-returned-btn');
  const markActiveBtn = document.getElementById('mark-active-btn');
  const setRuleBtn = document.getElementById('set-rule-btn');
  const dismissOrderBtn = document.getElementById('dismiss-order-btn');

  // Date editing handlers
  const editDateBtn = document.getElementById('edit-date-btn');
  const saveDateBtn = document.getElementById('save-date-btn');
  const cancelDateBtn = document.getElementById('cancel-date-btn');

  if (editDateBtn) {
    editDateBtn.addEventListener('click', () => {
      ReclaimSidebar.state.isEditingDate = true;
      renderDetailView(order, false);
    });
  }

  if (saveDateBtn) {
    saveDateBtn.addEventListener('click', () => {
      const input = document.getElementById('return-date-input');
      const errorEl = document.getElementById('date-error');

      // Clear previous error
      if (errorEl) errorEl.textContent = '';

      if (input?.value) {
        // Validate date before sending
        const validation = validateReturnDate(input.value);
        if (!validation.valid) {
          if (errorEl) {
            errorEl.textContent = validation.error;
          } else {
            showToast(validation.error, 'error');
          }
          return;
        }
        // Show saving state
        saveDateBtn.disabled = true;
        saveDateBtn.textContent = 'Saving...';
        updateOrderReturnDate(order.order_key, input.value);
      }
    });
  }

  if (cancelDateBtn) {
    cancelDateBtn.addEventListener('click', () => {
      ReclaimSidebar.state.isEditingDate = false;
      renderDetailView(order, needsEnrichment);
    });
  }

  if (markReturnedBtn) {
    markReturnedBtn.addEventListener('click', () => {
      showConfirmDialog(
        'Mark as Returned?',
        'This will remove the item from your active returns list.',
        () => {
          updateOrderStatus(order.order_key, 'returned');
          showToast('Marked as returned', 'success');
        }
      );
    });
  }

  if (markActiveBtn) {
    markActiveBtn.addEventListener('click', () => {
      updateOrderStatus(order.order_key, 'active');
      showToast('Moved back to active returns', 'success');
      // Also refresh returned orders list
      window.parent.postMessage({ type: 'RECLAIM_GET_RETURNED_ORDERS' }, '*');
    });
  }

  if (setRuleBtn) {
    setRuleBtn.addEventListener('click', () => {
      showMerchantRuleDialog(order.merchant_domain, order.merchant_display_name);
    });
  }

  if (dismissOrderBtn) {
    dismissOrderBtn.addEventListener('click', () => {
      dismissOrder(order.order_key);
    });
  }

}

/**
 * Show dialog to set merchant return window
 */
function showMerchantRuleDialog(merchantDomain, merchantName) {
  const windowDays = prompt(
    `Enter return window (in days) for ${merchantName}:`,
    '30'
  );

  if (windowDays && !isNaN(parseInt(windowDays))) {
    setMerchantRule(merchantDomain, parseInt(windowDays));
  }
}

/**
 * Show the list view (hide detail view)
 */
function showListView() {
  ReclaimSidebar.state.currentDetailOrder = null;
  ReclaimSidebar.state.isEditingDate = false; // Reset date editing state
  listView.classList.remove('hidden');
  detailView.classList.remove('active');
  backBtn.classList.add('hidden');
}


// =============================================================================
// API CALLS
// =============================================================================

/**
 * Fetch visible orders from content script
 */
async function fetchReturns() {
  try {
    window.parent.postMessage({ type: 'RECLAIM_GET_ORDERS' }, '*');
  } catch (error) {
    console.error('Reclaim Returns: Failed to request orders:', error);
    showToast('Failed to load returns', 'error');
    renderError('Failed to load returns');
  }
}

/**
 * Trigger enrichment for an order
 */
async function enrichOrder(orderKey) {
  ReclaimSidebar.state.isEnriching = true;
  renderEnrichingState();
  window.parent.postMessage({ type: 'RECLAIM_ENRICH_ORDER', order_key: orderKey }, '*');
}

/**
 * Set merchant return window rule
 */
async function setMerchantRule(merchantDomain, windowDays) {
  window.parent.postMessage({
    type: 'RECLAIM_SET_MERCHANT_RULE',
    merchant_domain: merchantDomain,
    window_days: windowDays
  }, '*');
}

/**
 * Validate YYYY-MM-DD date format
 */
function validateReturnDate(dateStr) {
  if (!dateStr) return { valid: false, error: 'Date is required' };

  // Check format
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRegex.test(dateStr)) {
    return { valid: false, error: 'Invalid date format' };
  }

  // Check if parseable
  const date = new Date(dateStr + 'T00:00:00');
  if (isNaN(date.getTime())) {
    return { valid: false, error: 'Invalid date' };
  }

  // Warn if more than 365 days in future (probably a typo)
  const oneYearFromNow = new Date();
  oneYearFromNow.setFullYear(oneYearFromNow.getFullYear() + 1);
  if (date > oneYearFromNow) {
    return {
      valid: false,
      error: 'Return date is more than 1 year away. Please double-check.'
    };
  }

  return { valid: true };
}

/**
 * Update the return-by date for a specific order
 */
function updateOrderReturnDate(orderKey, returnByDate) {
  window.parent.postMessage({
    type: 'RECLAIM_UPDATE_ORDER_RETURN_DATE',
    order_key: orderKey,
    return_by_date: returnByDate
  }, '*');
}

/**
 * Update order status via API (v0.6.2)
 */
async function updateOrderStatus(orderKey, newStatus) {
  try {
    window.parent.postMessage({
      type: 'RECLAIM_UPDATE_ORDER_STATUS',
      order_key: orderKey,
      status: newStatus
    }, '*');

    // Go back to list and refresh
    showListView();
    fetchReturns();
  } catch (error) {
    console.error('Reclaim Returns: Failed to update status:', error);
    showToast('Failed to update order status', 'error');
  }
}

/**
 * Dismiss an order (mark as not a purchase / irrelevant)
 */
function dismissOrder(orderKey) {
  updateOrderStatus(orderKey, 'dismissed');
  showToast('Order dismissed', 'success');
}


/**
 * Render error state
 */
function writeErrorView(message) {
  listView.innerHTML = `
    <div class="empty-state">
      <div class="icon">⚠️</div>
      <p><strong>Error</strong></p>
      <p style="font-size: 13px;">${escapeHtml(message)}</p>
      <button id="retry-btn" class="retry-btn">Retry</button>
    </div>
  `;

  document.getElementById('retry-btn')?.addEventListener('click', () => {
    window.parent.postMessage({ type: 'RECLAIM_RELOAD_PAGE' }, '*');
  });
}

function renderError(message) {
  // Guard: don't clobber the onboarding scan animation or the large-inbox
  // notice — a transient fetchReturns() error here usually means a single
  // request failed while a scan is still legitimately in progress underneath,
  // and overwriting that UI would also orphan its running timer. A genuine
  // SCAN failure is handled separately by handleScanFailure(), which is NOT
  // subject to this guard (it writes writeErrorView directly).
  if ((!ReclaimSidebar.state.onboardingCompleted && !ReclaimSidebar.state.hasCompletedFirstScan) ||
      ReclaimSidebar.state.largeInboxNoticeActive) {
    return;
  }

  writeErrorView(message);
}

/**
 * Stop every scan progress indicator and its timers. Safe to call repeatedly.
 */
function clearScanIndicators() {
  refreshBtn.classList.remove('scanning');
  refreshStatus.textContent = '';
  if (_scanSubtitleTimer) { clearInterval(_scanSubtitleTimer); _scanSubtitleTimer = null; }
  stopLargeInboxNotice();
  clearScanHeartbeat();
}

/**
 * A scan failed (threw) or hung (no progress for a long time). Clear the
 * scanning UI and surface a real error instead of leaving the user on an
 * indefinite spinner (or, if they already had a list, silently stalling).
 */
function handleScanFailure(errorMessage) {
  clearScanIndicators();

  const onScanView =
    !ReclaimSidebar.state.hasCompletedFirstScan && ReclaimSidebar.state.visibleOrders.length === 0;

  if (onScanView) {
    // First/onboarding scan never produced a list — replace the spinner with a
    // real error + retry. writeErrorView bypasses renderError's in-progress
    // guard intentionally: here the scan is genuinely over (failed).
    ReclaimSidebar.state.scanError = errorMessage || 'Scan failed. Please try again.';
    writeErrorView(ReclaimSidebar.state.scanError);
  } else {
    // User already has a list showing — don't blow it away; just tell them the
    // refresh failed.
    showToast('Scan failed — ' + (errorMessage || 'please try again'), 'error', 5000);
  }
}

// --- Scan heartbeat: backstop for a scan that neither completes nor fails ---
// (e.g. the MV3 service worker is killed mid-scan, so no notification is ever
// sent). Fires only after a long stretch with NO progress at all — reset on
// every progress message — so a healthy but slow large-inbox scan won't trip it.
let _scanHeartbeatTimeout = null;
const SCAN_HEARTBEAT_MS = 180000; // 3 min of total silence = treat as stuck

function startScanHeartbeat() {
  clearScanHeartbeat();
  _scanHeartbeatTimeout = setTimeout(() => {
    _scanHeartbeatTimeout = null;
    handleScanFailure('Scan timed out. Please try again.');
  }, SCAN_HEARTBEAT_MS);
}

function resetScanHeartbeat() {
  if (_scanHeartbeatTimeout) startScanHeartbeat();
}

function clearScanHeartbeat() {
  if (_scanHeartbeatTimeout) { clearTimeout(_scanHeartbeatTimeout); _scanHeartbeatTimeout = null; }
}

// =============================================================================
// MESSAGE HANDLING
// =============================================================================

// SEC: Expected parent origin — set from config init or derived from document.referrer
let _trustedParentOrigin = null;

window.addEventListener('message', (event) => {
  // SEC: Only accept messages from Gmail (where our content script runs).
  // First message sets the trusted origin; subsequent messages must match.
  const origin = event.origin;
  if (origin !== 'https://mail.google.com') {
    return;
  }
  if (!_trustedParentOrigin) {
    _trustedParentOrigin = origin;
  }

  // Receive config from parent (content script) — overrides defaults
  if (event.data?.type === 'RECLAIM_CONFIG_INIT') {
    const c = event.data.config || {};
    if (c.DATE_REFRESH_INTERVAL_MS) ReclaimSidebar.config.DATE_REFRESH_INTERVAL_MS = c.DATE_REFRESH_INTERVAL_MS;
    if (c.TOAST_DURATION_MS) ReclaimSidebar.config.TOAST_DURATION_MS = c.TOAST_DURATION_MS;
    if (c.TOAST_FADEOUT_MS) ReclaimSidebar.config.TOAST_FADEOUT_MS = c.TOAST_FADEOUT_MS;
    if (c.EXPIRING_SOON_DAYS) ReclaimSidebar.config.EXPIRING_SOON_DAYS = c.EXPIRING_SOON_DAYS;
    if (c.CRITICAL_DAYS) ReclaimSidebar.config.CRITICAL_DAYS = c.CRITICAL_DAYS;
    if (c.GMAIL_ACCOUNT_INDEX != null) ReclaimSidebar.config.GMAIL_ACCOUNT_INDEX = c.GMAIL_ACCOUNT_INDEX;
  }

  // Handle unified visible orders
  if (event.data?.type === 'RECLAIM_ORDERS_DATA') {
    ReclaimSidebar.state.visibleOrders = event.data.orders || [];
    ReclaimSidebar.state.ordersLoaded = true;

    // A 'sizing' scan-progress event may have arrived before this response —
    // its empty-state decision was deferred since visibleOrders/hasCompletedFirstScan
    // weren't trustworthy yet. Re-evaluate it now that real order data is in.
    if (ReclaimSidebar.state.pendingSizingEvent) {
      const pending = ReclaimSidebar.state.pendingSizingEvent;
      ReclaimSidebar.state.pendingSizingEvent = null;
      maybeShowLargeInboxNotice(pending);
    }

    // During onboarding, store data but don't render — preserve scanning animation
    // until RECLAIM_SCAN_COMPLETE sets hasCompletedFirstScan
    if (!ReclaimSidebar.state.onboardingCompleted && !ReclaimSidebar.state.hasCompletedFirstScan) {
      // Just store orders for wizard to use later; don't render yet
    } else {
      if (ReclaimSidebar.state.visibleOrders.length > 0) {
        ReclaimSidebar.state.hasCompletedFirstScan = true;
        startDateRefreshTimer();
      }
      renderListView();
    }

    if (ReclaimSidebar.state.wizardPending) {
      ReclaimSidebar.state.wizardPending = false;
      startWizard();
    }

    // Show deferred scan-complete toast now that we have order data
    if (ReclaimSidebar.state.pendingScanToast) {
      ReclaimSidebar.state.pendingScanToast = null;

      const { active, expired } = getOrdersByStatus();
      const expiringSoon = active.filter(o => {
        const d = getDaysUntil(o.return_by_date);
        return d !== null && d >= 0 && d <= ReclaimSidebar.config.EXPIRING_SOON_DAYS;
      });

      if (ReclaimSidebar.state.scanNotice) {
        showToast(ReclaimSidebar.state.scanNotice, 'info', 6000);
      } else if (active.length === 0 && expired.length === 0) {
        showToast('Scan complete — no returns to track', 'info');
      } else if (expiringSoon.length > 0) {
        showToast(`${active.length} active return${active.length === 1 ? '' : 's'}, ${expiringSoon.length} expiring soon`, 'success', 5000);
      } else if (active.length > 0) {
        showToast(`${active.length} active return${active.length === 1 ? '' : 's'} tracked`, 'success');
      } else {
        showToast('Scan complete', 'info');
      }
    }
  }

  // Handle returned orders data (for undo drawer)
  if (event.data?.type === 'RECLAIM_RETURNED_ORDERS_DATA') {
    ReclaimSidebar.state.returnedOrders = event.data.orders || [];
    if (ReclaimSidebar.state.onboardingCompleted || ReclaimSidebar.state.hasCompletedFirstScan) {
      renderListView();
    }
  }

  // Handle API error
  if (event.data?.type === 'RECLAIM_RETURNS_ERROR') {
    renderError(event.data.message || 'Unknown error');
  }

  // Handle status update confirmation
  if (event.data?.type === 'RECLAIM_STATUS_UPDATED') {
    // Refresh the list
    fetchReturns();
  }

  // Handle scan progress updates
  if (event.data?.type === 'RECLAIM_SCAN_PROGRESS') {
    // Any progress proves the scan is alive — push back the stuck-scan backstop.
    resetScanHeartbeat();
    if (event.data.phase === 'sizing') {
      // The sidebar's own initial order load (RECLAIM_ORDERS_DATA, fetched
      // independently via fetchReturns()) races this scan-progress push —
      // both are triggered around sidebar load with no fixed ordering. If
      // orders haven't loaded yet, visibleOrders/hasCompletedFirstScan are
      // still session-initial defaults, not a trustworthy signal of whether
      // this is really an empty inbox — defer the decision until they have.
      if (!ReclaimSidebar.state.ordersLoaded) {
        ReclaimSidebar.state.pendingSizingEvent = event.data;
        return;
      }
      maybeShowLargeInboxNotice(event.data);
      return;
    }

    // Suppress the bottom status bar's live text whenever a richer
    // in-list progress indicator (the onboarding scanning animation, or
    // the large-inbox notice) is already showing — one indicator is enough.
    if (!ReclaimSidebar.state.onboardingCompleted || ReclaimSidebar.state.largeInboxNoticeActive) return;

    const { checked, processed, found, pending } = event.data;
    let progressText = 'Scanning…';
    if (typeof checked === 'number' && typeof found === 'number') {
      progressText = `${checked} checked · ${found} found`;
    } else if (typeof pending === 'number') {
      progressText = `Processing ${pending}…`;
    }
    refreshStatus.textContent = progressText;
    if (!refreshBtn.classList.contains('scanning')) {
      refreshBtn.classList.add('scanning');
    }
  }

  // Handle scan failure — surface a real error instead of an endless spinner
  // (or a silently stalled list). Reaches here from SCAN_FAILED_NOTIFICATION
  // (auto scan threw) or the manual-rescan catch in content.js.
  if (event.data?.type === 'RECLAIM_SCAN_FAILED') {
    console.warn('Reclaim Returns: Scan failed', event.data?.error);
    handleScanFailure(event.data?.error);
    return;
  }

  // Handle scan complete notification
  if (event.data?.type === 'RECLAIM_SCAN_COMPLETE') {
    console.log('Reclaim Returns: Scan complete', event.data);

    // The background answers a manual rescan with an error object if it failed,
    // or if a scan was already running. That one reports back by itself.
    const answer = event.data.result || {};
    if (answer.in_progress) return;
    if (event.data.error || answer.success === false) {
      handleScanFailure(event.data.error || answer.error);
      return;
    }

    // Check if this is the first scan during onboarding. Matches the
    // 'sizing'-phase check above: both onboardingCompleted and
    // hasCompletedFirstScan must still be false.
    const isOnboarding = !ReclaimSidebar.state.onboardingCompleted && !ReclaimSidebar.state.hasCompletedFirstScan;
    const stats = event.data.result?.stats || {};

    if (isOnboarding && stats.capped && !stats.paused_until) {
      // More cycles remain — the backfill alarm will trigger the next one
      // shortly. Keep the scanning view (and the large-inbox timer, if
      // showing) up; don't advance to the wizard yet. If scans are paused,
      // the next one can be hours away, so show what was found so far.
      return;
    }

    ReclaimSidebar.state.hasCompletedFirstScan = true;
    ReclaimSidebar.state.scanError = null;
    clearScanIndicators();
    ReclaimSidebar.state.scanNotice = describeIncompleteScan(stats);

    if (isOnboarding) {
      ReclaimSidebar.state.wizardPending = true;
    } else {
      // Defer toast until orders data arrives so we can include expiring count
      ReclaimSidebar.state.pendingScanToast = {
        newCount: event.data.new_orders || 0,
        processedCount: event.data.processed || 0,
      };
    }

    // Refresh the returns list
    // Guard in renderListView passes because hasCompletedFirstScan is now true
    fetchReturns();
  }

  // Handle enrichment result (v0.6.2)
  if (event.data?.type === 'RECLAIM_ENRICH_RESULT') {
    ReclaimSidebar.state.isEnriching = false;
    if (event.data.order && ReclaimSidebar.state.currentDetailOrder) {
      // Update with enriched order data
      ReclaimSidebar.state.currentDetailOrder = event.data.order;
      renderDetailView(event.data.order, event.data.state === 'not_found');
    }
  }

  // Handle merchant rule set confirmation
  if (event.data?.type === 'RECLAIM_MERCHANT_RULE_SET') {
    // Refresh to show updated deadlines
    fetchReturns();
    if (ReclaimSidebar.state.currentDetailOrder) {
      // Re-fetch the current order
      window.parent.postMessage({
        type: 'RECLAIM_GET_ORDER',
        order_key: ReclaimSidebar.state.currentDetailOrder.order_key
      }, '*');
    }
  }

  // Handle order return date update confirmation
  if (event.data?.type === 'RECLAIM_ORDER_RETURN_DATE_UPDATED') {
    if (event.data.error) {
      // Show error but keep editing mode open so user can retry
      const errorEl = document.getElementById('date-error');
      const saveBtn = document.getElementById('save-date-btn');
      if (errorEl) {
        errorEl.textContent = event.data.error;
      } else {
        showToast('Failed to save: ' + event.data.error, 'error');
      }
      // Re-enable save button
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
      }
    } else {
      // Success - close editor and show confirmation
      ReclaimSidebar.state.isEditingDate = false;
      showToast('Return date updated', 'success');

      // Refresh to show updated date
      fetchReturns();
      if (ReclaimSidebar.state.currentDetailOrder && event.data.order_key === ReclaimSidebar.state.currentDetailOrder.order_key) {
        // Re-fetch the current order to get updated data
        window.parent.postMessage({
          type: 'RECLAIM_GET_ORDER',
          order_key: ReclaimSidebar.state.currentDetailOrder.order_key
        }, '*');
      }
    }
  }

  // Handle order data (for refreshing detail view)
  if (event.data?.type === 'RECLAIM_ORDER_DATA') {
    if (event.data.order && ReclaimSidebar.state.currentDetailOrder &&
        event.data.order.order_key === ReclaimSidebar.state.currentDetailOrder.order_key) {
      ReclaimSidebar.state.currentDetailOrder = event.data.order;
      renderDetailView(event.data.order, !event.data.order.return_by_date);
    }
  }

});

// =============================================================================
// EVENT HANDLERS
// =============================================================================

// Close button
closeBtn.addEventListener('click', () => {
  window.parent.postMessage({ type: 'RECLAIM_CLOSE_SIDEBAR' }, '*');
});

// Back button
backBtn.addEventListener('click', () => {
  showListView();
});

// Refresh button - trigger rescan
refreshBtn.addEventListener('click', () => {
  refreshBtn.classList.add('scanning');
  refreshStatus.textContent = 'Scanning...';
  // Request rescan from parent (content script)
  window.parent.postMessage({ type: 'RECLAIM_RESCAN_EMAILS' }, '*');
});

// Expired orders now shown in accordion at top of list

// =============================================================================
// ONBOARDING — Scanning Animation + Wizard
// =============================================================================

const SCAN_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>`;

const SCAN_SUBTITLES = [
  'Looking for upcoming return deadlines in your recent purchases.',
  'Checking merchant return policies...',
  'Detecting return time frames...',
  'Almost there, just a little longer...',
  'Matching orders with return windows...',
];

let _scanSubtitleIndex = 0;
let _scanSubtitleTimer = null;

/**
 * Render the first-scan animation in the list view area
 */
function renderScanningAnimation() {
  _scanSubtitleIndex = 0;
  listView.innerHTML = `
    <div class="onboarding-scan">
      <div class="onboarding-scan-icon">${SCAN_ICON_SVG}</div>
      <div class="onboarding-scan-title">Finding return windows...</div>
      <div class="onboarding-scan-subtitle" id="scan-subtitle">${SCAN_SUBTITLES[0]}</div>
    </div>
  `;
  // Hide the bottom status bar during onboarding scan
  refreshStatus.textContent = '';

  // Arm the stuck-scan backstop: if no scan progress arrives for a long stretch
  // (e.g. the service worker died mid-scan and no completion is ever sent),
  // fall back to an error+retry instead of spinning forever.
  startScanHeartbeat();

  // Rotate subtitle every 6 seconds
  if (_scanSubtitleTimer) clearInterval(_scanSubtitleTimer);
  _scanSubtitleTimer = setInterval(() => {
    _scanSubtitleIndex = (_scanSubtitleIndex + 1) % SCAN_SUBTITLES.length;
    const el = document.getElementById('scan-subtitle');
    if (el) {
      el.style.opacity = '0';
      setTimeout(() => {
        el.textContent = SCAN_SUBTITLES[_scanSubtitleIndex];
        el.style.opacity = '1';
      }, 300);
    } else {
      clearInterval(_scanSubtitleTimer);
    }
  }, 6000);
}

let _largeInboxTimerInterval = null;
let _largeInboxElapsedSeconds = 0;

/**
 * Replace the onboarding scan animation with a ticking elapsed-time timer,
 * shown only when the scanner has told us (via the 'sizing' phase) that this
 * inbox has more candidates than fit in one scan cycle. The timer only
 * starts once this is called — right after the 'sizing' broadcast, before
 * the slow per-email work begins — and backfill cycles now chain within
 * about a minute of each other (not up to 45 minutes), so the elapsed time
 * shown here reads as genuine scanning time, not inflated by idle gaps.
 */
/**
 * Decide whether to show the ticking large-inbox timer, given a 'sizing'-phase
 * scan-progress event. Only called once ordersLoaded is known true, so
 * visibleOrders/hasCompletedFirstScan reflect real state, not session defaults.
 */
function maybeShowLargeInboxNotice(sizingEventData) {
  // Show it any time the sidebar is currently displaying the empty "nothing
  // to show yet" scanning state — true first-ever onboarding, OR a fresh
  // sidebar session that hasn't completed a scan yet this session and has
  // no orders on screen — as long as the backend reports a large, multi-cycle
  // backlog. Don't fire it if orders are already visible (e.g. a routine
  // periodic rescan of an already-populated list) — that case keeps using
  // only the footer status bar, as today.
  const showingEmptyScanState =
    ReclaimSidebar.state.visibleOrders.length === 0 && !ReclaimSidebar.state.hasCompletedFirstScan;
  if (showingEmptyScanState && sizingEventData.large) {
    showLargeInboxNotice();
  }
}

function showLargeInboxNotice() {
  if (_largeInboxTimerInterval) return; // already showing
  ReclaimSidebar.state.largeInboxNoticeActive = true;

  if (_scanSubtitleTimer) {
    clearInterval(_scanSubtitleTimer);
    _scanSubtitleTimer = null;
  }

  listView.innerHTML = `
    <div class="onboarding-scan onboarding-scan-large">
      <div class="onboarding-scan-timer" id="large-inbox-timer">00:00</div>
      <div class="onboarding-scan-subtitle">Wow, you have a large inbox — we'll keep working through it</div>
    </div>
  `;
  refreshStatus.textContent = '';

  _largeInboxElapsedSeconds = 0;
  _largeInboxTimerInterval = setInterval(() => {
    _largeInboxElapsedSeconds += 1;
    const el = document.getElementById('large-inbox-timer');
    if (!el) {
      clearInterval(_largeInboxTimerInterval);
      _largeInboxTimerInterval = null;
      return;
    }
    const m = String(Math.floor(_largeInboxElapsedSeconds / 60)).padStart(2, '0');
    const s = String(_largeInboxElapsedSeconds % 60).padStart(2, '0');
    el.textContent = `${m}:${s}`;
  }, 1000);
}

/**
 * Stop the large-inbox timer. Safe to call even if it was never started.
 */
function stopLargeInboxNotice() {
  ReclaimSidebar.state.largeInboxNoticeActive = false;
  if (_largeInboxTimerInterval) {
    clearInterval(_largeInboxTimerInterval);
    _largeInboxTimerInterval = null;
  }
}

// ----- Wizard -----

const WIZARD_STEPS = [
  {
    target: '.return-card',
    title: 'Your inbox, scanned',
    copy: 'Reclaim just checked your last 60 days of email and found your recent purchases. It rescans automatically.',
    view: 'list',
  },
  {
    target: '.expired-accordion',
    fallbackTarget: '.return-card:last-child',
    title: 'Expired orders fade away',
    copy: "When a return window passes, the order moves here. No action needed \u2014 Reclaim handles it.",
    view: 'list',
  },
  {
    target: '.detail-section',
    title: 'How deadlines work',
    copy: "If the email states a return date, Reclaim uses it. If not, it estimates one from the store's usual policy, or from 30 days if it doesn't know the store. Edit it anytime.",
    view: 'detail',
  },
  {
    target: '.detail-email-link',
    title: 'Jump to the original email',
    copy: 'Need to start a return? This link opens the order confirmation right in Gmail.',
    view: 'detail',
    skippable: true, // skip if target missing
  },
];

/**
 * Start the onboarding wizard
 */
function startWizard() {
  const { scanNotice } = ReclaimSidebar.state;
  // Edge case: 0 orders
  if (ReclaimSidebar.state.visibleOrders.length === 0) {
    completeOnboarding(scanNotice || 'No recent purchases found. Reclaim will check automatically.');
    return;
  }
  if (scanNotice) showToast(scanNotice, 'info', 6000);
  ReclaimSidebar.state.onboardingWizardStep = 1;
  showWizardStep(1);
}

// Persistent overlay elements (created once, updated per step)
let _wizardOverlay = null;
let _wizardSpotlight = null;
let _wizardTooltip = null;

/**
 * Show a specific wizard step
 */
function showWizardStep(step) {
  if (step < 1 || step > WIZARD_STEPS.length) {
    completeOnboarding();
    return;
  }

  const def = WIZARD_STEPS[step - 1];

  // Navigate to correct view if needed
  if (def.view === 'detail' && !ReclaimSidebar.state.currentDetailOrder) {
    const firstOrder = ReclaimSidebar.state.visibleOrders[0];
    if (firstOrder) {
      showDetailView(firstOrder);
    }
  } else if (def.view === 'list' && ReclaimSidebar.state.currentDetailOrder) {
    showListView();
  }

  // Small delay to let view render
  requestAnimationFrame(() => {
    const targetEl = document.querySelector(def.target) ||
                     (def.fallbackTarget && document.querySelector(def.fallbackTarget));

    if (!targetEl && def.skippable) { advanceWizard(); return; }
    if (!targetEl) { advanceWizard(); return; }

    updateWizardOverlay(targetEl, def, step);
  });
}

/**
 * Create or update the wizard overlay with spotlight and tooltip
 */
function updateWizardOverlay(targetEl, def, step) {
  const totalSteps = getActualStepCount();
  const displayStep = getDisplayStepNumber(step);
  const rect = targetEl.getBoundingClientRect();
  const pad = 6;

  const isLast = step === WIZARD_STEPS.length ||
    (step === WIZARD_STEPS.length - 1 && WIZARD_STEPS[WIZARD_STEPS.length - 1].skippable && !document.querySelector(WIZARD_STEPS[WIZARD_STEPS.length - 1].target));

  // First step: create overlay elements
  if (!_wizardOverlay) {
    _wizardOverlay = document.createElement('div');
    _wizardOverlay.className = 'wizard-overlay';
    _wizardOverlay.addEventListener('click', (e) => {
      if (e.target === _wizardOverlay) advanceWizard();
    });

    _wizardSpotlight = document.createElement('div');
    _wizardSpotlight.className = 'wizard-spotlight';

    _wizardTooltip = document.createElement('div');
    _wizardTooltip.className = 'wizard-tooltip';

    _wizardOverlay.appendChild(_wizardSpotlight);
    _wizardOverlay.appendChild(_wizardTooltip);
    document.body.appendChild(_wizardOverlay);

    // Fade in on first step
    requestAnimationFrame(() => _wizardOverlay.classList.add('visible'));
  }

  // Update spotlight position (CSS transition handles animation)
  _wizardSpotlight.style.top = `${rect.top - pad}px`;
  _wizardSpotlight.style.left = `${rect.left - pad}px`;
  _wizardSpotlight.style.width = `${rect.width + pad * 2}px`;
  _wizardSpotlight.style.height = `${rect.height + pad * 2}px`;

  // Update tooltip content
  _wizardTooltip.innerHTML = `
    <div class="wizard-tooltip-title">${escapeHtml(def.title)}</div>
    <div class="wizard-tooltip-copy">${escapeHtml(def.copy)}</div>
    <div class="wizard-tooltip-footer">
      <span class="wizard-step-indicator">${displayStep} of ${totalSteps}</span>
      <button class="wizard-next-btn">${isLast ? 'Got it' : 'Next'}</button>
    </div>
  `;

  // Position tooltip below or above the spotlight
  _wizardTooltip.style.top = '';
  _wizardTooltip.style.bottom = '';
  const viewportHeight = window.innerHeight;
  if (rect.bottom + 180 < viewportHeight) {
    _wizardTooltip.style.top = `${rect.bottom + 12}px`;
  } else {
    _wizardTooltip.style.bottom = `${viewportHeight - rect.top + 12}px`;
  }

  // Wire up next button
  _wizardTooltip.querySelector('.wizard-next-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    advanceWizard();
  });
}

/**
 * Count how many steps will actually show (excluding skippable ones with no target)
 */
function getActualStepCount() {
  let count = 0;
  for (const s of WIZARD_STEPS) {
    if (s.skippable) {
      // Only count if target exists (check in list or detail view context)
      // For simplicity, just count all non-skippable + assume email link exists
      count++;
    } else {
      count++;
    }
  }
  return count;
}

/**
 * Get display step number (adjusting for any earlier skipped steps)
 */
function getDisplayStepNumber(step) {
  return step;
}

/**
 * Advance to the next wizard step
 */
function advanceWizard() {
  const current = ReclaimSidebar.state.onboardingWizardStep;
  const next = current + 1;

  if (next > WIZARD_STEPS.length) {
    completeOnboarding();
    return;
  }

  ReclaimSidebar.state.onboardingWizardStep = next;
  showWizardStep(next);
}

/**
 * Remove wizard overlay from DOM and clear references
 */
function removeWizardOverlay() {
  if (_wizardOverlay) {
    _wizardOverlay.remove();
    _wizardOverlay = null;
    _wizardSpotlight = null;
    _wizardTooltip = null;
  }
}

/**
 * Complete the onboarding process
 */
function completeOnboarding(customMessage) {
  removeWizardOverlay();
  ReclaimSidebar.state.onboardingCompleted = true;
  ReclaimSidebar.state.onboardingWizardStep = 0;
  chrome.storage.local.set({ onboarding_completed: true });
  showToast(customMessage || 'You\'re all set!', customMessage ? 'info' : 'success');
}

// =============================================================================
// INITIALIZATION
// =============================================================================

document.addEventListener('DOMContentLoaded', async () => {
  // Initialize theme before rendering
  await initTheme();
  updateThemeToggle();

  // Theme toggle handler
  const themeToggleBtn = document.getElementById('theme-toggle-btn');
  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', async () => {
      await cycleTheme();
      updateThemeToggle();
    });
  }

  // Check onboarding status before rendering
  try {
    const stored = await chrome.storage.local.get(
      ['onboarding_completed', 'backfill_complete', 'scan_paused_until_ms']);
    if (!stored.onboarding_completed) {
      ReclaimSidebar.state.onboardingCompleted = false;
      const isPaused = Date.now() < stored.scan_paused_until_ms;
      if (stored.backfill_complete || isPaused) {
        // Gmail was reloaded during setup. The first scan is already over, so
        // no scan would come along to end the scanning animation.
        ReclaimSidebar.state.hasCompletedFirstScan = true;
        ReclaimSidebar.state.wizardPending = true;
        if (isPaused) {
          ReclaimSidebar.state.scanNotice =
            describeIncompleteScan({ paused_until: stored.scan_paused_until_ms });
        }
      } else {
        renderScanningAnimation();
      }
    }
  } catch (e) {
    // Storage API not available (e.g. in tests) — treat as completed
    console.warn('Reclaim: Could not check onboarding status:', e);
  }

  // Signal ready to parent
  window.parent.postMessage({ type: 'RECLAIM_RETURNS_SIDEBAR_READY' }, '*');

  // Fetch initial data
  fetchReturns();

  // Fetch returned orders for undo drawer
  window.parent.postMessage({ type: 'RECLAIM_GET_RETURNED_ORDERS' }, '*');
});

// Refresh when tab becomes visible (user switches back to Gmail)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && ReclaimSidebar.state.visibleOrders.length > 0) {
    renderListView();  // Refresh date displays
    fetchReturns();    // Also fetch fresh data
  }
});

// Clean up intervals when iframe is about to be destroyed (Gmail navigation)
window.addEventListener('beforeunload', () => {
  stopDateRefreshTimer();
});
