'use client';

// ============================================================================
// PULSE Workforce OS — Employee document viewer (preview + print + download)
// ----------------------------------------------------------------------------
// Full-screen portal that shows one DECRYPTED employee document:
//   • PDFs  → the shared PdfZoomViewer opened at ACTUAL SIZE (100%) — every
//     page is stacked in ONE scrollable column, so a multi-page PDF is
//     scrolled through like the original (page nav / zoom / fit modes too);
//   • images → lightbox at the ORIGINAL pixel size (zoom in/out, and the
//     canvas scrolls when the picture is bigger than the viewport);
//   • Download saves the file to disk and the preview STAYS OPEN;
//   • Print opens the browser print dialog for the document;
//   • ONLY the Close (X) button closes the preview.
// The parent supplies a browser-usable object URL of the decrypted bytes and
// revokes it when this viewer closes.
// ============================================================================

import { useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Download, FileText, Image as ImageIcon, Minus, Percent, Plus, Printer, X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { PdfZoomViewer } from '@/components/sites/pdf-zoom-viewer';
import { cn } from '@/lib/utils';

/** anchor-click download of an object URL (same-origin → always allowed) */
function downloadUrl(url: string, name: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'];

export function EmployeeDocViewer({
  name,
  ext,
  url,
  onClose,
}: {
  /** display name, e.g. "Passport — Ahmed Ali" (no extension) */
  name: string;
  /** original extension (pdf / jpg / jpeg / png / webp) */
  ext: string;
  /** object URL of the DECRYPTED document bytes */
  url: string;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  /** natural pixel size of an image document (original size rendering) */
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);

  const e = ext.toLowerCase().trim().replace(/^\./, '');
  const isPdf = e === 'pdf';
  const isImage = IMAGE_EXTS.includes(e);
  const fileName = `${name}.${e || 'bin'}`;

  const printImage = () => {
    const w = window.open('', '_blank', 'width=900,height=700');
    if (!w) {
      toast.error('The print window was blocked — allow popups for this site to print.');
      return;
    }
    const safe = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    w.document.write(
      `<!doctype html><html><head><title>${safe}</title>` +
      '<style>@page{margin:8mm}body{margin:0;display:flex;align-items:flex-start;justify-content:center;background:#fff}' +
      'img{max-width:100%}</style></head>' +
      `<body><img src="${url}" alt="${safe}" onload="setTimeout(function(){window.focus();window.print();},200)"></body></html>`,
    );
    w.document.close();
  };

  // ---------------------------------------------------------------------------
  // PDF — shared zoom viewer at ACTUAL SIZE, every page in one scroll column
  // ---------------------------------------------------------------------------
  if (isPdf) {
    return createPortal(
      <div
        className="fixed inset-0 z-50 flex flex-col bg-background"
        role="dialog"
        aria-label={`${name} preview`}
      >
        <PdfZoomViewer
          url={url}
          fileName={fileName}
          initialFit="actual"
          onDownload={() => downloadUrl(url, fileName)}
          onClose={onClose}
        />
      </div>,
      document.body,
    );
  }

  // ---------------------------------------------------------------------------
  // Unsupported type — no in-app render, still downloadable
  // ---------------------------------------------------------------------------
  if (!isImage) {
    return createPortal(
      <div className="fixed inset-0 z-50 flex flex-col bg-background/95 backdrop-blur-sm" role="dialog" aria-label={`${name} preview`}>
        <div className="flex items-center gap-2 border-b border-border/60 bg-card/70 px-4 py-2.5">
          <p className="min-w-0 flex-1 truncate text-sm font-semibold">{fileName}</p>
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => downloadUrl(url, fileName)}>
            <Download size={14} /> Download
          </Button>
          <Button variant="ghost" size="icon" className="size-8" onClick={onClose} aria-label="Close preview">
            <X size={16} />
          </Button>
        </div>
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-8 py-6 text-center">
            <FileText size={26} className="text-muted-foreground" />
            <p className="text-sm font-medium">No in-app preview for .{e || 'unknown'} files</p>
            <p className="max-w-sm text-xs text-muted-foreground">
              The document is decrypted and ready — use Download to save it with its original name.
            </p>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  // ---------------------------------------------------------------------------
  // Image — original pixel size (zoom), scrollable canvas
  // ---------------------------------------------------------------------------
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex flex-col bg-background/95 backdrop-blur-sm"
      role="dialog"
      aria-label={`${name} preview`}
    >
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-card/70 px-4 py-2.5">
        <span className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border/60 bg-muted/40 px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
          <ImageIcon size={12} /> {e}
        </span>
        <p className="min-w-0 flex-1 truncate text-sm font-semibold" title={fileName}>{name}</p>
        {natural && (
          <span className="hidden shrink-0 text-[11px] tabular-nums text-muted-foreground sm:block">
            {natural.w} × {natural.h} px
          </span>
        )}
        <div className="flex items-center gap-1 rounded-lg border border-border/60 bg-background/60 px-1 py-0.5">
          <Button
            variant="ghost" size="icon" className="size-7"
            onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
            aria-label="Zoom out" title="Zoom out"
          >
            <Minus size={13} />
          </Button>
          <span className="w-11 text-center text-[11px] font-medium tabular-nums text-muted-foreground">
            {Math.round(zoom * 100)}%
          </span>
          <Button
            variant="ghost" size="icon" className="size-7"
            onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
            aria-label="Zoom in" title="Zoom in"
          >
            <Plus size={13} />
          </Button>
          <Button
            variant="ghost" size="icon" className="size-7"
            onClick={() => setZoom(1)}
            aria-label="Original size" title="Original size (100%)"
          >
            <Percent size={13} />
          </Button>
        </div>
        <Button
          variant="outline" size="sm" className="gap-1.5"
          onClick={() => downloadUrl(url, fileName)}
        >
          <Download size={14} /> Download
        </Button>
        <Button
          variant="outline" size="sm" className="gap-1.5 hover:border-brand/40 hover:bg-brand/10 hover:text-brand"
          onClick={printImage}
        >
          <Printer size={14} /> Print
        </Button>
        <Button variant="ghost" size="icon" className="size-8" onClick={onClose} aria-label="Close preview">
          <X size={16} />
        </Button>
      </div>

      {/* image canvas — original size by default, scrolls when larger */}
      <div className="flex-1 overflow-auto bg-neutral-100 p-4 dark:bg-neutral-900">
        <div className="flex min-h-full">
          <img
            src={url}
            alt={name}
            onLoad={(ev) => {
              const img = ev.currentTarget;
              if (img.naturalWidth > 0) setNatural({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            style={natural ? { width: Math.round(natural.w * zoom), height: Math.round(natural.h * zoom) } : undefined}
            className={cn(
              'm-auto rounded-lg border border-border/60 bg-white shadow-lg',
              !natural && 'max-h-[calc(100dvh-6rem)] max-w-full',
            )}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}
