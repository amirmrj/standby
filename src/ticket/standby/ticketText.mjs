// For the original Standby.riv with @rive-app/canvas-advanced 2.45.0.
// These are exported text run names. They stay fixed as the displayed text changes.
const runs = {
  originCode: 'HND', originName: 'Tokyo Haneda',
  destinationCode: 'LHR', destinationName: 'London Heathrow',
  connection: 'VIA HEL',
  departureTime: '20:50', departureDate: 'Tue 9 Mar',
  arrivalTime: '07:45', arrivalDate: 'Wed 10 Mar',
  partySize: '02', partyNote: 'Together',
  flightNumbers: 'BO 72   /   BO 1311', total: '€235 total',
  seat1: '12A', seat2: '12B'
}

// Call once per artboard. Pass a complete formatted snapshot on every change.
// Missing values clear the previous offer. No playback or booking side effects.
export function bindTicketText(artboard) {
  const fields = Object.entries(runs).map(([key, name]) => {
    const run = artboard.textRun(name)
    if (!run) throw new Error('Missing Standby text run: ' + name)
    return {key, run}
  })
  return function setTicketText(ticket) {
    for (const {key, run} of fields) {
      const value = String(ticket[key] ?? '')
      if (run.text !== value) run.text = value
    }
  }
}
