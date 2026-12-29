export function actions(ticket) {
 return ticket.journey ? ['build','author','test','verify'] : ['build','test'];
}
