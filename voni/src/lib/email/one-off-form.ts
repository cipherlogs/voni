/**
 * The one-off click's form id.
 *
 * The targets are chosen once, in the Targets card, but the button that runs
 * the click lives in the Grafana card beside the check it proves. An input can
 * belong to a form it is not nested in via its `form` attribute, so the two
 * cards share this one id rather than a second copy of the list.
 *
 * It is a constant module because both components are client modules and
 * neither may import the other: the panel renders the form, the card renders
 * the ticks, and a string typed twice is how they drift apart.
 */
export const ONE_OFF_CLICK_FORM_ID = "email-one-off-click";
