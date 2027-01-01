/** One reference shown by ConfirmDeleteDialog: a Worker, queue or other
 *  resource whose relationship can block or explain a delete. */
export interface ConfirmDeleteReference {
  key: string
  label: string
  to?: string
  detail?: string
}
