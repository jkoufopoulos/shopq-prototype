/**
 * Reclaim Popup Script
 * Handles popup UI interactions for Reclaim feature
 */

watchForProblems('popup');

// Update return counts display using local storage via background script
async function updateReturnCounts() {
  try {
    const result = await chrome.runtime.sendMessage({ type: 'GET_VISIBLE_ORDERS' });
    const orders = result.orders || [];

    const expiringCount = orders.filter((order) => {
      const daysLeft = getDaysUntil(order.return_by_date);
      return daysLeft !== null && daysLeft >= 0 && daysLeft <= CONFIG.EXPIRING_SOON_DAYS;
    }).length;

    document.getElementById('expiringCount').textContent = expiringCount;
    document.getElementById('activeCount').textContent = orders.length;

    // Highlight if there are expiring items
    const expiringEl = document.getElementById('expiringCount');
    if (expiringCount > 0) {
      expiringEl.classList.add('urgent');
    } else {
      expiringEl.classList.remove('urgent');
    }
  } catch (error) {
    console.error('Failed to fetch return counts:', error);
    document.getElementById('expiringCount').textContent = '-';
    document.getElementById('activeCount').textContent = '-';
  }
}

// Scan for purchases button
document.getElementById('scanEmails').addEventListener('click', async () => {
  const btn = document.getElementById('scanEmails');
  const status = document.getElementById('statusMessage');

  btn.textContent = 'Scanning...';
  btn.disabled = true;
  status.textContent = '';

  try {
    status.textContent = 'Checking recent emails for purchases';
    status.style.color = 'var(--rc-accent-primary)';

    // Wait for scan to actually complete
    const result = await chrome.runtime.sendMessage({ type: 'SCAN_FOR_PURCHASES' });

    await updateReturnCounts();
    btn.textContent = 'Scan for Purchases';
    btn.disabled = false;

    if (result && result.success === false) {
      status.textContent = result.error || 'Scan failed';
      status.style.color = 'var(--rc-status-critical-text)';
    } else {
      status.textContent = describeIncompleteScan(result?.stats || {}) || 'Scan complete';
    }
  } catch (error) {
    btn.textContent = 'Scan for Purchases';
    btn.disabled = false;
    status.textContent = error.message || 'Scan failed';
    status.style.color = 'var(--rc-status-critical-text)';
  }
});

// Open sidebar button - opens Gmail and focuses the sidebar
document.getElementById('openSidebar').addEventListener('click', async () => {
  await openGmail();
  window.close();
});

// Copy report button - for telling us about a problem. Shows what it copied,
// so that the user can see what they are about to share.
document.getElementById('copyReport').addEventListener('click', async () => {
  const btn = document.getElementById('copyReport');
  const text = document.getElementById('reportText');
  const message = document.getElementById('reportMessage');

  btn.disabled = true;
  try {
    text.value = await createReport();
    document.getElementById('reportCopied').classList.add('shown');
    try {
      await navigator.clipboard.writeText(text.value);
      message.textContent = 'Copied. This is all of it. Paste it where you report the problem.';
    } catch {
      text.focus();
      text.select();
      message.textContent = "Couldn't copy it. Copy the selected text yourself.";
    }
  } catch (error) {
    console.error('Failed to create the report:', error);
    document.getElementById('statusMessage').textContent = "Couldn't create the report";
  } finally {
    btn.disabled = false;
  }
});

// Initialize theme
initTheme().then(async () => {
  const toggleBtn = document.getElementById('theme-toggle');
  if (toggleBtn) {
    const state = await getThemeToggleState();
    toggleBtn.innerHTML = state.icon;
    toggleBtn.title = state.label;
    toggleBtn.addEventListener('click', async () => {
      await cycleTheme();
      const newState = await getThemeToggleState();
      toggleBtn.innerHTML = newState.icon;
      toggleBtn.title = newState.label;
    });
  }
});

// Initialize
updateReturnCounts();

