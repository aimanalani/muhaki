// Choosing a service marks its card and names it on the order button.
const order = document.querySelector('.button')

for (const card of document.querySelectorAll('.services article')) {
  card.querySelector('button').addEventListener('click', () => {
    document.querySelector('.services .selected')?.classList.remove('selected')
    card.classList.add('selected')
    order.textContent = 'اطلب: ' + card.querySelector('h2').textContent
  })
}
