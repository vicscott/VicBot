/**
 * Library, alarms and the plugin market used to be modal dialogs of their own. Settings is the only
 * modal now, and each of those surfaces is a page inside it, so a page stands in for the dialog it
 * used to be: `showModal()` opens Settings on that page, `close()` leaves Settings, and `open`
 * reports whether the page is the visible one. Keeping the call shape means a page's own code did
 * not have to learn a second navigation model.
 */
export interface PanelDialog {
  readonly open: boolean;
  showModal(): void;
  close(): void;
}

export interface PanelHost {
  show: () => void;
  hide: () => void;
  isOpen: () => boolean;
}

export function panelDialog(host: PanelHost): PanelDialog {
  return {
    get open(): boolean {
      return host.isOpen();
    },
    showModal: () => host.show(),
    close: () => host.hide(),
  };
}
