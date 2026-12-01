// Create a survey or move appointment.
// Steps (errors after step 1 do not roll back the row):
//   1. Database row in relokates_appointments
//   2. Google Calendar event
//   3. Customer email confirmation
//   4. Quote status auto-advance

import { requireAuthWithBranch, selectBranchDb, actorName } from './_session.js';
import { getQuote, createAppointment, updateAppointment, updateQuote, fetchMovesOnDate, appendNote, logActivity,
  getAppointment, deleteAppointment } from './_db.js';
import { createEvent, buildAppointmentEvent, isGcalConfigured, updateEvent, deleteEvent } from './_gcal.js';
import { sendSurveyConfirmation, sendBookingConfirmation, sendPackingConfirmation,
  sendRescheduleNotice, sendCancellationNotice } from './_email.js';
import { rescheduleAppointment, removeAppointment } from './_appt-actions.js';

export default async function handler(req, res) {
  const auth = requireAuthWithBranch(req, res);
  if (!auth) return;
  if (!selectBranchDb(auth, res)) return;

  // Changes to an existing booking. Scoped to the session's branch.
  if (req.method === 'PATCH' || req.method === 'DELETE') {
    const deps = { getAppointment, updateAppointment, deleteAppointment, getQuote, updateQuote, appendNote, logActivity,
      updateEvent, deleteEvent, sendRescheduleNotice, sendCancellationNotice };
    const actor = actorName(req);
    const branchSource = auth.branchSource || null;
    try {
      if (req.method === 'DELETE') {
        // "Remove" is silent; ?notify=1 is "Cancel booking" (emails the customer).
        if (auth.role === 'staff') return res.status(403).json({ error: 'removing a booking is not available on the staff login' });
        const id = (req.body && req.body.id) || req.query.id;
        const out = await removeAppointment(deps, { id, actor, notify: req.query.notify === '1', branchSource });
        return res.status(out.status).json(out.body);
      }
      const b = req.body || {};
      const out = await rescheduleAppointment(deps, { id: b.id, scheduled_for: b.scheduled_for, actor, notify: b.notify === true, branchSource });
      return res.status(out.status).json(out.body);
    } catch (e) {
      console.error('appointment change', e);
      return res.status(500).json({ ok: false, error: String(e.message || e) });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  const { lead_id, type, scheduled_for, duration_minutes = 60, address, notes } = req.body || {};
  if (!lead_id || !type || !scheduled_for) {
    return res.status(400).json({ error: 'lead_id, type and scheduled_for required' });
  }
  if (!['survey', 'move', 'packing'].includes(type)) {
    return res.status(400).json({ error: 'type must be survey, move or packing' });
  }

  const errors = [];
  let quote;
  try {
    quote = await getQuote(lead_id);
    if (!quote) return res.status(404).json({ error: 'lead not found' });
    // Branch sessions may only book against their own branch's leads.
    if (auth.branchSource && quote.source !== auth.branchSource) {
      return res.status(404).json({ error: 'lead not found' });
    }
  } catch (e) {
    return res.status(500).json({ error: `database: ${e.message}` });
  }
  const customer = { name: quote.name, email: quote.email, phone: quote.phone };

  let appointment;
  try {
    appointment = await createAppointment({
      lead_id, type, scheduled_for,
      duration_minutes,
      address: address || quote.move_from || null,
      notes: notes || null,
    });
  } catch (e) {
    return res.status(500).json({ error: `database appointment: ${e.message}` });
  }

  // Google Calendar.
  let event = null;
  if (isGcalConfigured()) {
    try {
      event = await createEvent(buildAppointmentEvent({
        type, scheduledFor: scheduled_for, durationMinutes: duration_minutes,
        customer, address: address || quote.move_from, notes,
      }));
      await updateAppointment(appointment.id, { gcal_event_id: event.id });
      appointment.gcal_event_id = event.id;
    } catch (e) {
      errors.push({ step: 'gcal', message: e.message });
    }
  }

  // Customer email.
  if (customer.email) {
    try {
      const send = type === 'survey' ? sendSurveyConfirmation : type === 'packing' ? sendPackingConfirmation : sendBookingConfirmation;
      await send({ customer, scheduledFor: scheduled_for, address: address || quote.move_from, notes });
      await updateAppointment(appointment.id, { email_sent: true });
      appointment.email_sent = true;
    } catch (e) {
      errors.push({ step: 'email', message: e.message });
    }
  }

  // Status advance - survey/move drive the pipeline; a packing day does not
  // (it is day one of a 2-day job; the separate move booking sets move_booked).
  if (type !== 'packing') {
    try {
      await updateQuote(lead_id, { status: type === 'survey' ? 'survey_booked' : 'move_booked' });
    } catch (e) {
      errors.push({ step: 'status', message: e.message });
    }
  }

  // Audit trail (best-effort).
  const actor = actorName(req);
  const typeLabel = type === 'survey' ? 'Survey' : type === 'packing' ? 'Packing day' : 'Move';
  try {
    await appendNote(lead_id, `${typeLabel} booked by ${actor} for ${scheduled_for}`);
    await logActivity({ actor, action: `booked ${type}`, lead_id, lead_name: quote.name, detail: scheduled_for });
  } catch (_) { /* non-fatal */ }

  // Booking-conflict warning: other move jobs already on that day.
  let conflicts = [];
  if (type === 'move') {
    try {
      const day = String(scheduled_for).slice(0, 10);
      const others = await fetchMovesOnDate(day, lead_id);
      const names = [];
      for (const o of others) {
        try {
          const q = await getQuote(o.lead_id);
          if (!q || !q.name) continue;
          // Branch sessions only see clashes with their own branch's moves -
          // head-office customer names must never surface in a branch view.
          if (auth.branchSource && q.source !== auth.branchSource) continue;
          names.push(q.name);
        } catch (_) { /* skip */ }
      }
      conflicts = [...new Set(names)];
    } catch (_) { /* non-fatal */ }
  }

  return res.status(200).json({
    ok: true,
    appointment,
    event_link: event?.htmlLink || null,
    conflicts,
    errors,
  });
}
