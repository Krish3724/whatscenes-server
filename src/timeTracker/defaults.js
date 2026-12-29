// Categories, task types and tags present on first start. Admins can change all of these in the app.
export const defaultCategories = [
  { kind: 'work', name: 'Social media', types: ['Static posts', 'LinkedIn posts', 'LinkedIn thought leadership'] },
  { kind: 'work', name: 'Outreach', types: ['Search and reach out', 'Reporting'] },
  { kind: 'work', name: 'Product and tech', types: ['Copy changes', 'Add/modify screens', 'Admin tool', 'Host tool', 'Timesheets'] },
  { kind: 'work', name: 'Event ops', types: ['Venue coordination', 'Venue search and outreach', 'In the event', 'Recce'] },
  { kind: 'work', name: 'Business ops', types: ['Bank', 'Admin', 'Goods purchasing'] },
  { kind: 'work', name: 'Strategy and planning', types: ['Business planning', 'To-dos'] },
  { kind: 'work', name: 'Customer', types: ['Calls'] },
  { kind: 'work', name: 'Internal meetings' },
  { kind: 'work', name: 'Others', ownType: true }, // people type their own task type
  { kind: 'timed', name: 'Personal time' },
  { kind: 'timed', name: 'House chores' },
  { kind: 'leave', name: 'Casual leave' },
  { kind: 'leave', name: 'Sick leave' },
];
