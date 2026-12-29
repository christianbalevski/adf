/** A refused save, on the provider's row and atop its form: the edits shown are not saved. */
export function ProviderSaveError({ message }: { message: string }) {
  return (
    <p role="alert" className="rounded-[var(--adf-ui-control-radius)] bg-[var(--adf-ui-danger-subtle)] px-3 py-2 text-[12px] leading-5 text-[var(--adf-ui-danger)]">
      Not saved: {message}
    </p>
  )
}
