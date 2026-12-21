// Project page: keeps the Application card's status line current while a
// pause, resume or restart is running, then reloads once it settles so the
// buttons and history match the new state. Without JS the page still works;
// the owner just refreshes.
(function () {
  'use strict';

  // Preselect the viewer's own timezone in the schedule form.
  const timezoneSelect = document.querySelector('[data-default-timezone]');
  if (timezoneSelect) {
    try {
      const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (own && timezoneSelect.querySelector(`option[value="${CSS.escape(own)}"]`)) {
        timezoneSelect.value = own;
      }
    } catch {
      // Keep the server default (UTC).
    }
  }

  const card = document.querySelector('[data-lifecycle-status-url]');
  if (!card) {
    return;
  }
  const statusLine = card.querySelector('[data-lifecycle-live]');
  const url = card.getAttribute('data-lifecycle-status-url');
  const isPending = card.getAttribute('data-lifecycle-pending') === 'true';
  if (!statusLine || !url || !isPending) {
    return;
  }

  const STAGE_COPY = {
    ACCEPTED: 'Waiting for the worker to pick this up…',
    ROUTING: 'Switching visitors to the paused page…',
    STOPPING: 'Stopping the app…',
    VERIFYING: 'Checking that the app has stopped…',
    CAPACITY: 'Checking capacity…',
    STARTING: 'Starting the app…',
    HEALTH_CHECK: 'Waiting for the health check…',
    RESTARTING: 'Restarting the app…',
    DEPLOYING: 'Deploying the new release…',
  };
  const POLL_MS = 3000;
  const MAX_POLLS = 200;
  let polls = 0;
  let lastText = statusLine.textContent;

  function setText(text) {
    if (text && text !== lastText) {
      statusLine.textContent = text;
      lastText = text;
    }
  }

  async function poll() {
    polls += 1;
    let body;
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error(String(response.status));
      }
      body = await response.json();
    } catch {
      setText('Could not refresh the status. Reload the page to check again.');
      return;
    }
    const pending = body.pendingOperation;
    if (!pending) {
      window.location.reload();
      return;
    }
    setText(STAGE_COPY[pending.stage] || STAGE_COPY.ACCEPTED);
    if (polls < MAX_POLLS) {
      window.setTimeout(poll, POLL_MS);
    }
  }

  window.setTimeout(poll, POLL_MS);
})();
