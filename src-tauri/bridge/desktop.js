// The desktop view owns openApp, its Vuex catalogue, and the dialog refs.
function desktopRoot() {
  let view = document.querySelector(".page_main")?.__vue__
  while (view && typeof view.openApp !== "function") view = view.$parent
  return view
}

function desktopView() {
  const view = desktopRoot()
  return Array.isArray(view?.getAppTree) ? view : null
}
