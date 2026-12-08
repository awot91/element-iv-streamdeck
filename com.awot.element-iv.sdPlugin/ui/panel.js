// Shared by the settings panels: shows the rows that go with the current choices.
//
//   <div data-when="background=image" hidden>            shown while that setting has that value
//   <div data-when="press=output,tap=output" hidden>     … while any of them has
//
// A setting the user has not touched counts as its default, given as data-default on the control.

(() => {
  const valueOf = (name) => {
    const control = document.querySelector(`[setting="${name}"]`);
    return control?.value || control?.dataset.default;
  };
  const update = () => {
    for (const el of document.querySelectorAll("[data-when]")) {
      el.hidden = !el.dataset.when.split(",").some((condition) => {
        const [name, value] = condition.split("=");
        return valueOf(name) === value;
      });
    }
  };
  // Fired by every control, also when the stored settings arrive. It does not bubble, hence "capture".
  document.addEventListener("valuechange", update, true);
  document.addEventListener("DOMContentLoaded", update);
})();
