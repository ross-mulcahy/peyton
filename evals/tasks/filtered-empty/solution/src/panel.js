export function panel(books, draft, showAll = false) {
  const visible = books.filter(book=>showAll || !book.hidden).map(book=>book.id);
  const notice = visible.length || (!books.length && draft !== null) ? null : books.length ? 'Show hidden books' : 'Add a book';
  return {visible,draft,notice};
}
