// Changes to an existing booking: reschedule, cancel and remove.
//   reschedule - new date/time; emails the customer only when notify === true
//   remove     - takes the booking off; never emails
//   cancel     - remove with notify === true: also emails a cancellation
// Data access is passed in (deps) so the rules can be tested without a
// database, Google or Gmail. The caller must already have pointed the
// database at the right branch and passes branchSource for scoping.
const LABEL = { survey: 'Survey', packing: 'Packing day', move: 'Moving day' };

const fmt = (iso) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

// The calendar day in the UK for a UTC instant, as YYYY-MM-DD.
const ukDay = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });

// Load the booking and its lead; a branch session only sees its own leads.
async function loadScoped(deps, id, branchSource) {
  const appt = await deps.getAppointment(id);
  if (!appt) return {};
  const lead = await deps.getQuote(appt.lead_id);
  if (!lead) return {};
  if (branchSource && lead.source !== branchSource) return {};
  return { appt, lead };
}

export async function rescheduleAppointment(deps, { id, scheduled_for, actor, notify = false, branchSource = null }) {
  if (!id || !scheduled_for) return { status: 400, body: { error: 'id and scheduled_for are required' } };
  const when = new Date(scheduled_for);
  if (isNaN(when)) return { status: 400, body: { error: 'invalid date' } };
  const iso = when.toISOString();

  const { appt: before, lead } = await loadScoped(deps, id, branchSource);
  if (!before) return { status: 404, body: { error: 'appointment not found' } };

  // 1. The booking itself. Must never be blocked by the calendar or email.
  const appointment = await deps.updateAppointment(id, { scheduled_for: iso });

  // 2. Google Calendar, without notifying the guest. Tolerate failure.
  const errors = [];
  if (before.gcal_event_id) {
    try {
      const end = new Date(when.getTime() + (Number(before.duration_minutes) || 60) * 60000);
      await deps.updateEvent(before.gcal_event_id, {
        start: { dateTime: iso, timeZone: 'Europe/London' },
        end: { dateTime: end.toISOString(), timeZone: 'Europe/London' },
      });
    } catch (e) {
      errors.push({ step: 'gcal', message: String(e.message || e) });
    }
  }

  // 3. A moving day carries the lead's move date with it.
  let move_date;
  if (before.type === 'move') {
    try { await deps.updateQuote(before.lead_id, { move_date: ukDay(iso) }); move_date = ukDay(iso); } catch {}
  }

  // 4. Customer email, only when asked for (notify === true).
  let emailed = false;
  if (notify === true) {
    try {
      if (lead.email) {
        await deps.sendRescheduleNotice({
          customer: { name: lead.name, email: lead.email }, type: before.type,
          scheduledFor: iso, previousFor: before.scheduled_for, address: before.address,
        });
        emailed = true;
      } else errors.push({ step: 'email', message: 'no customer email on file' });
    } catch (e) {
      errors.push({ step: 'email', message: String(e.message || e) });
    }
  }

  // 5. Audit trail (best-effort).
  const label = LABEL[before.type] || 'Booking';
  const detail = `${label} moved from ${fmt(before.scheduled_for)} to ${fmt(iso)}`;
  try { await deps.appendNote(before.lead_id, `${detail} by ${actor} (${emailed ? 'customer emailed the new date' : 'customer not emailed'})`); } catch {}
  try { await deps.logActivity({ actor, action: 'rescheduled booking', lead_id: before.lead_id, lead_name: lead.name, detail }); } catch {}

  return { status: 200, body: { ok: true, appointment, errors, emailed, move_date } };
}

export async function removeAppointment(deps, { id, actor, notify = false, branchSource = null }) {
  if (!id) return { status: 400, body: { error: 'id is required' } };
  const { appt: gone, lead } = await loadScoped(deps, id, branchSource);
  if (!gone) return { status: 404, body: { error: 'appointment not found' } };
  await deps.deleteAppointment(id);

  const errors = [];
  if (gone.gcal_event_id) {
    try { await deps.deleteEvent(gone.gcal_event_id); }
    catch (e) { errors.push({ step: 'gcal', message: String(e.message || e) }); }
  }

  let emailed = false;
  if (notify === true) {
    try {
      if (lead.email) {
        await deps.sendCancellationNotice({
          customer: { name: lead.name, email: lead.email }, type: gone.type,
          scheduledFor: gone.scheduled_for, address: gone.address,
        });
        emailed = true;
      } else errors.push({ step: 'email', message: 'no customer email on file' });
    } catch (e) {
      errors.push({ step: 'email', message: String(e.message || e) });
    }
  }

  const label = LABEL[gone.type] || 'Booking';
  const verb = notify === true ? 'cancelled' : 'removed';
  const detail = `${label} on ${fmt(gone.scheduled_for)} ${verb}`;
  try { await deps.appendNote(gone.lead_id, `${detail} by ${actor} (${emailed ? 'customer emailed the cancellation' : 'customer not emailed'})`); } catch {}
  try { await deps.logActivity({ actor, action: `${verb} booking`, lead_id: gone.lead_id, lead_name: lead.name, detail }); } catch {}

  return { status: 200, body: { ok: true, removed: id, emailed, errors } };
}
