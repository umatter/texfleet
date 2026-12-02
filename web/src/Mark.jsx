// The TexFleet mark: the editorial grid reduced to a square — paper field,
// ink rules, one red cell. Same geometry as web/public/favicon.svg; keep the
// two in step.
export default function Mark({ size = 20 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" style={{ display: 'block' }}>
      <rect width="32" height="32" fill="#0A0A0A" />
      <rect x="2" y="2" width="28" height="28" fill="#FAFAF7" />
      <rect x="19" y="2" width="2" height="28" fill="#0A0A0A" />
      <rect x="21" y="12" width="9" height="2" fill="#0A0A0A" />
      <rect x="2" y="21" width="17" height="2" fill="#0A0A0A" />
      <rect x="21" y="2" width="9" height="10" fill="#E0311A" />
    </svg>
  );
}
