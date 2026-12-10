/* KostKita site actions — registered with the runtime (spec §3.1).
 * Each action declares name, purpose, JSON Schema and effect. The runtime
 * validates arguments and shows a review dialog before any write action.
 * These run only in the visitor's browser, on this site's own data.
 */
'use strict';

export function createActions(store) {
  return [
    {
      name: 'get_kost_state',
      description: 'Read the current kost room list (prices, facilities, availability) and bookings. Read-only.',
      parameters: { type: 'object', properties: {}, required: [] },
      effect: 'read',
      handler: async () => store.getState(),
    },
    {
      name: 'book_viewing',
      description: 'Book a demo viewing of a kost room. Requires room_id, visitor_name and date (YYYY-MM-DD). Returns a booking receipt with a reference. The runtime asks the visitor to confirm before this runs.',
      parameters: {
        type: 'object',
        properties: {
          room_id: { type: 'string', description: 'Room id, e.g. melati' },
          visitor_name: { type: 'string', description: 'Visitor name' },
          date: { type: 'string', description: 'Viewing date YYYY-MM-DD', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
        required: ['room_id', 'visitor_name', 'date'],
      },
      effect: 'write',
      handler: async (args) => store.bookViewing(args),
    },
    {
      name: 'cancel_booking',
      description: 'Cancel a demo viewing booking by its reference (e.g. KK-0001).',
      parameters: {
        type: 'object',
        properties: {
          booking_ref: { type: 'string', description: 'Booking reference, e.g. KK-0001' },
        },
        required: ['booking_ref'],
      },
      effect: 'write',
      handler: async (args) => store.cancelBooking(args.booking_ref),
    },
  ];
}
