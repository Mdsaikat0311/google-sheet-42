import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  Edit3,
  Calendar,
  Send,
  Loader2,
  Code2,
  Plus,
  Minus,
  AlertCircle,
  Globe,
  Package,
  Sparkles,
  FileText,
  Image as ImageIcon,
  ChevronRight,
  Upload,
  CheckCircle2,
  Trash2,
} from 'lucide-react';
import { Order, OrderStatus } from '../types';
import { getStoredSheetSources } from '../services/sheets';
import { isPluginMode, getActivePluginSites, getPluginSites, pluginMeta } from '../services/plugin';
import { CustomProductGroup, getCustomProductGroups } from '../services/productConfig';

interface NewOrderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (order: Order) => Promise<boolean | void> | void;
  isSubmitting: boolean;
  sheetSources?: string[];
  listProductNames?: string[];
  productGroups?: CustomProductGroup[];
  onSourcesSynced?: (sources: string[]) => void;
}

// Column I (Source) options
const getAvailableSources = (sources?: string[]) =>
  sources && sources.length > 0 ? sources : getStoredSheetSources();

// Column J (Status) options
const availableStatuses: OrderStatus[] = [
  'Procecing',
  'Hold',
  'Complete',
  'Cancel',
  'Pending',
  'In Review',
  'Partial',
];

/**
 * Format real-time timestamp (Column A format)
 */
const getRealTimeSheetDate = (): string => {
  const now = new Date();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  const y = now.getFullYear();
  const hh = now.getHours();
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${m}/${d}/${y} ${hh}:${mm}:${ss}`;
};

const readAndCompressImage = (file: File): Promise<{ base64: string; mimeType: string; previewUrl: string }> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('ছবি পড়া যায়নি'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      if (!dataUrl) {
        reject(new Error('ছবির ডাটা খালি'));
        return;
      }
      const img = new Image();
      img.onerror = () => {
        const mimeType = file.type || 'image/jpeg';
        const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
        resolve({ base64, mimeType, previewUrl: dataUrl });
      };
      img.onload = () => {
        const MAX_DIM = 1600;
        let { width, height } = img;
        if (width <= MAX_DIM && height <= MAX_DIM && file.size <= 1.2 * 1024 * 1024) {
          const mimeType = file.type || 'image/jpeg';
          const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
          resolve({ base64, mimeType, previewUrl: dataUrl });
          return;
        }
        const scale = Math.min(1, MAX_DIM / Math.max(width, height));
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          const mimeType = file.type || 'image/jpeg';
          const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
          resolve({ base64, mimeType, previewUrl: dataUrl });
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const compressedUrl = canvas.toDataURL('image/jpeg', 0.85);
        resolve({
          base64: compressedUrl.split(',')[1] || '',
          mimeType: 'image/jpeg',
          previewUrl: compressedUrl,
        });
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });

export const NewOrderModal: React.FC<NewOrderModalProps> = ({
  isOpen,
  onClose,
  onSubmit,
  isSubmitting,
  sheetSources,
  productGroups,
  onSourcesSynced,
}) => {
  const pluginActive = isPluginMode();
  const activeSites = useMemo(() => getActivePluginSites(), [isOpen]);
  const websiteOptions = useMemo(() => {
    if (activeSites.length > 0) return activeSites;
    return getPluginSites().filter((s) => Boolean(String(s.url || '').trim()));
  }, [activeSites, isOpen]);

  // Strictly mirror Dashboard Product Settings (user-created products) + No Sellect
  const resolvedProductGroups = useMemo<CustomProductGroup[]>(
    () => (productGroups !== undefined ? productGroups : getCustomProductGroups()),
    [isOpen, productGroups]
  );

  const availableProducts = useMemo<Array<{ id: string; name: string }>>(() => {
    return [
      { id: 'NO_SELLECT', name: 'No Sellect' },
      ...resolvedProductGroups.map((g) => ({ id: g.id, name: g.name })),
    ];
  }, [resolvedProductGroups]);

  const [livePluginSources, setLivePluginSources] = useState<string[] | null>(null);
  const availableSources = useMemo(() => {
    if (livePluginSources && livePluginSources.length > 0) return livePluginSources;
    return getAvailableSources(sheetSources);
  }, [isOpen, livePluginSources, sheetSources]);

  const [selectedSiteId, setSelectedSiteId] = useState('');
  const [invoiceId, setInvoiceId] = useState('');
  const [orderDateTime, setOrderDateTime] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerAddress, setCustomerAddress] = useState('');
  const [price, setPrice] = useState<string>('');
  const [quantity, setQuantity] = useState<number>(1);
  const [selectedProductId, setSelectedProductId] = useState('NO_SELLECT');
  const [source, setSource] = useState('Website');
  const [status, setStatus] = useState<OrderStatus>('Complete');
  const [notes, setNotes] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isLocalSubmitting, setIsLocalSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const wasOpenRef = useRef(false);

  // Auto Entry (Paste Text / Screenshot AI extraction) state
  const [isAutoEntryOpen, setIsAutoEntryOpen] = useState(false);
  const [autoEntryTab, setAutoEntryTab] = useState<'text' | 'screenshot'>('text');
  const [autoEntryText, setAutoEntryText] = useState('');
  const [autoEntryImage, setAutoEntryImage] = useState<{
    base64: string;
    mimeType: string;
    previewUrl: string;
    fileName: string;
  } | null>(null);
  const [isExtracting, setIsExtracting] = useState(false);
  const [autoEntryError, setAutoEntryError] = useState<string | null>(null);
  const [autoEntrySuccess, setAutoEntrySuccess] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Live-fetch order sources from connected WooCommerce plugin whenever modal opens, selected website changes, or while open
  useEffect(() => {
    if (!isOpen || !pluginActive) return;
    let cancelled = false;
    const syncSources = async () => {
      try {
        const meta = await pluginMeta(selectedSiteId || undefined);
        const fetched = (meta.sources || []).map((s) => String(s || '').trim()).filter(Boolean);
        if (!cancelled && fetched.length > 0) {
          setLivePluginSources(fetched);
          if (!selectedSiteId || websiteOptions.length <= 1) {
            try {
              localStorage.setItem('app_sheet_sources', JSON.stringify(fetched));
            } catch {}
            onSourcesSynced?.(fetched);
          }
        }
      } catch {
        // ignore transient network errors and retain cached sources
      }
    };
    syncSources();
    const interval = setInterval(syncSources, 4000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [isOpen, pluginActive, selectedSiteId, websiteOptions.length]);

  // Keep selected source valid if live plugin sources change
  useEffect(() => {
    if (!isOpen || availableSources.length === 0) return;
    if (!availableSources.includes(source)) {
      setSource(availableSources[0]);
    }
  }, [isOpen, availableSources, source]);

  // Auto-populate real-time date/time and defaults ONLY when modal first opens
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      isSubmittingRef.current = false;
      setIsLocalSubmitting(false);
      setValidationError(null);
      setLivePluginSources(null);
      setSelectedSiteId(websiteOptions[0]?.id || '');
      setInvoiceId(`INV-${Math.floor(1000 + Math.random() * 9000)}`);
      setOrderDateTime(getRealTimeSheetDate());
      setCustomerName('');
      setCustomerPhone('');
      setCustomerAddress('');
      setPrice('');
      setQuantity(1);
      setSelectedProductId(availableProducts[1]?.id || 'NO_SELLECT');
      setSource(availableSources[0] || 'Website');
      setStatus('Complete');
      setNotes('');
      setIsAutoEntryOpen(false);
      setAutoEntryTab('text');
      setAutoEntryText('');
      setAutoEntryImage(null);
      setAutoEntryError(null);
      setAutoEntrySuccess(null);
      setIsExtracting(false);
    } else if (!isOpen) {
      wasOpenRef.current = false;
    }
  }, [isOpen, availableProducts, availableSources, websiteOptions]);

  // Always keep website selector locked to the FIRST site by default if current ID is invalid/missing
  useEffect(() => {
    if (!isOpen || websiteOptions.length === 0) return;
    if (!selectedSiteId || !websiteOptions.some((s) => s.id === selectedSiteId)) {
      setSelectedSiteId(websiteOptions[0].id);
    }
  }, [isOpen, websiteOptions, selectedSiteId]);

  // Allow pasting a screenshot directly from clipboard while Auto Entry is open
  useEffect(() => {
    if (!isOpen || !isAutoEntryOpen) return;
    const handlePaste = async (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            try {
              const processed = await readAndCompressImage(file);
              setAutoEntryImage({ ...processed, fileName: file.name || 'pasted-screenshot.png' });
              setAutoEntryTab('screenshot');
              setAutoEntryError(null);
            } catch (err: any) {
              setAutoEntryError(err?.message || 'ছবি পড়া যায়নি');
            }
            return;
          }
        }
      }
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [isOpen, isAutoEntryOpen]);

  if (!isOpen) return null;

  const chosenProduct =
    availableProducts.find((p) => p.id === selectedProductId) || availableProducts[0];
  const chosenSite =
    websiteOptions.find((s) => s.id === selectedSiteId) || websiteOptions[0];
  const isNoSellect = !chosenProduct || chosenProduct.id === 'NO_SELLECT';

  const findMatchingProductId = (matchedName: string, productText: string): string | null => {
    const candidates = [matchedName, productText]
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean);
    if (candidates.length === 0) return null;

    // 1. Exact group name or alias match
    for (const cand of candidates) {
      const exactGroup = resolvedProductGroups.find((g) => g.name.trim().toLowerCase() === cand);
      if (exactGroup) return exactGroup.id;
      const exactAlias = resolvedProductGroups.find((g) =>
        (g.subNames || []).some((sub) => sub.trim().toLowerCase() === cand)
      );
      if (exactAlias) return exactAlias.id;
    }

    // 2. Partial inclusion match (prefer longest matching name/alias)
    let best: { id: string; score: number } | null = null;
    for (const g of resolvedProductGroups) {
      const terms = [g.name, ...(g.subNames || [])]
        .map((t) => String(t || '').trim().toLowerCase())
        .filter((t) => t.length >= 2);
      for (const term of terms) {
        for (const cand of candidates) {
          if (cand.includes(term) || term.includes(cand)) {
            const score = Math.min(term.length, cand.length);
            if (!best || score > best.score) {
              best = { id: g.id, score };
            }
          }
        }
      }
    }
    return best ? best.id : null;
  };

  const handleScreenshotSelected = async (file: File | null | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setAutoEntryError('অনুগ্রহ করে একটি সঠিক ছবি (PNG, JPG, WebP) সিলেক্ট করুন।');
      return;
    }
    try {
      const processed = await readAndCompressImage(file);
      setAutoEntryImage({
        ...processed,
        fileName: file.name || 'screenshot.jpg',
      });
      setAutoEntryError(null);
    } catch (err: any) {
      setAutoEntryError(err?.message || 'ছবি প্রসেস করা যায়নি।');
    }
  };

  const handleAutoExtract = async () => {
    if (isExtracting) return;
    setAutoEntryError(null);

    if (autoEntryTab === 'text' && !autoEntryText.trim()) {
      setAutoEntryError('অনুগ্রহ করে অর্ডার মেসেজ বা এক্সেলের লেখা পেস্ট করুন।');
      return;
    }
    if (autoEntryTab === 'screenshot' && !autoEntryImage) {
      setAutoEntryError('অনুগ্রহ করে একটি স্ক্রিনশট আপলোড বা পেস্ট করুন।');
      return;
    }

    if (typeof window !== 'undefined' && /\.github\.io$/i.test(window.location.hostname)) {
      setAutoEntryError('অটো এন্ট্রি (AI) ব্যবহারের জন্য অ্যাপের সার্ভার ভার্সন থেকে ওপেন করুন।');
      return;
    }

    setIsExtracting(true);
    try {
      const resp = await fetch('/api/extract-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(autoEntryTab === 'text'
            ? { text: autoEntryText.trim() }
            : {
                imageBase64: autoEntryImage?.base64 || '',
                imageMimeType: autoEntryImage?.mimeType || 'image/jpeg',
              }),
          products: resolvedProductGroups.map((g) => ({
            id: g.id,
            name: g.name,
            subNames: g.subNames || [],
          })),
        }),
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json?.success || !json?.data) {
        throw new Error(json?.error || `এক্সট্রাক্ট ব্যর্থ হয়েছে (HTTP ${resp.status})`);
      }

      const ext = json.data as {
        customerName: string;
        customerPhone: string;
        customerAddress: string;
        price: number;
        quantity: number;
        productText: string;
        matchedProductName: string;
        notes: string;
      };

      const filledLabels: string[] = [];
      if (ext.customerName) {
        setCustomerName(ext.customerName);
        filledLabels.push('নাম');
      }
      if (ext.customerPhone) {
        setCustomerPhone(ext.customerPhone);
        filledLabels.push('ফোন');
      }
      if (ext.customerAddress) {
        setCustomerAddress(ext.customerAddress);
        filledLabels.push('ঠিকানা');
      }
      if (ext.price > 0) {
        setPrice(String(ext.price));
        filledLabels.push('মূল্য');
      }
      if (ext.quantity >= 1 && (ext.quantity > 1 || /\bqty\b|quantity|পরিমাণ|পিস|pcs|টি/i.test(autoEntryText))) {
        setQuantity(ext.quantity);
        if (ext.quantity > 1) filledLabels.push('পরিমাণ');
      }

      const matchedProdId = findMatchingProductId(ext.matchedProductName, ext.productText);
      if (matchedProdId) {
        setSelectedProductId(matchedProdId);
        filledLabels.push('প্রোডাক্ট');
      }

      if (ext.notes) {
        setNotes(ext.notes);
        filledLabels.push('নোট');
      } else if (ext.productText && !matchedProdId) {
        // Keep unrecognized product text visible in notes so user doesn't lose it
        setNotes((prev) => (prev.trim() ? prev : ext.productText));
      }

      if (filledLabels.length === 0) {
        setAutoEntryError('কোনো অর্ডার তথ্য খুঁজে পাওয়া যায়নি। পরিষ্কার লেখা বা স্ক্রিনশট দিয়ে আবার চেষ্টা করুন।');
        return;
      }

      // Always preserve the first website selection (never switch to second site)
      setSelectedSiteId((prev) =>
        prev && websiteOptions.some((s) => s.id === prev) ? prev : websiteOptions[0]?.id || ''
      );
      setValidationError(null);
      setAutoEntrySuccess(
        `অটো এন্ট্রি সম্পন্ন: ${filledLabels.join(', ')} ফর্মে বসে গেছে — সাবমিট করার আগে একবার যাচাই করে নিন।`
      );
      setIsAutoEntryOpen(false);
    } catch (err: any) {
      setAutoEntryError(err?.message || 'তথ্য এক্সট্রাক্ট করা যায়নি। আবার চেষ্টা করুন।');
    } finally {
      setIsExtracting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current || isSubmitting || isLocalSubmitting) {
      return;
    }
    if (!customerName.trim()) {
      setValidationError('অনুগ্রহ করে গ্রাহকের নাম লিখুন');
      return;
    }
    setValidationError(null);

    isSubmittingRef.current = true;
    setIsLocalSubmitting(true);

    const currentSheetDate = orderDateTime.trim() || getRealTimeSheetDate();
    const productName = isNoSellect ? '' : chosenProduct.name;

    const newOrder: Order = {
      id: invoiceId || `INV-${Math.floor(1000 + Math.random() * 9000)}`,
      customerName: customerName.trim(),
      customerPhone: customerPhone.trim() || '01700000000',
      customerAddress: customerAddress.trim() || 'ঢাকা',
      product: productName,
      variant: isNoSellect ? 'No Sellect' : chosenProduct.name,
      ...(!isNoSellect && chosenProduct
        ? {
            manualProductGroupId: chosenProduct.id,
            manualProductName: chosenProduct.name,
          }
        : {}),
      source: source,
      amount: Number(price) || 0,
      total: Number(price) || 0,
      quantity: Math.max(1, Number(quantity) || 1),
      status: status,
      trackingCode: '',
      courierStatus: '',
      steadfastStatus: 'No Sellect',
      notes: notes.trim() || undefined,
      date: currentSheetDate,
      rawDate: currentSheetDate,
      ...(chosenSite
        ? {
            pluginSiteId: chosenSite.id,
            pluginSiteUrl: chosenSite.url,
            pluginSiteName: chosenSite.name || chosenSite.url,
          }
        : {}),
    };

    try {
      const ok = await onSubmit(newOrder);
      if (ok !== false) {
        onClose();
      } else {
        setValidationError('অর্ডারটি WooCommerce-এ সেভ করা যায়নি, প্লাগইন সংযোগ চেক করুন');
      }
    } finally {
      isSubmittingRef.current = false;
      setIsLocalSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="bg-[#14151e] border border-[#2c3044] rounded-2xl w-full max-w-lg shadow-2xl p-4 sm:p-6 space-y-4 my-auto max-h-[92vh] overflow-y-auto animate-fadeIn"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-[#232636] sticky -top-4 bg-[#14151e] z-10 -mt-1 pt-1">
          <div>
            <h2 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
              <Edit3 className="w-4 h-4 sm:w-5 sm:h-5 text-pink-400" />
              {pluginActive ? 'নতুন অর্ডার তৈরি করুন (WooCommerce-এ সেভ হবে)' : 'নতুন অর্ডার তৈরি করুন (শিটে সেভ হবে)'}
            </h2>
            <p className="text-xs text-gray-400 mt-0.5">
              অর্ডার #{invoiceId} • {pluginActive ? 'WooCommerce প্লাগইন অটো-সিঙ্ক' : 'লাইভ শিট অটো-সিঙ্ক'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-[#202434] transition-colors cursor-pointer active:scale-95"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Auto Entry Banner Card (matching Steadfast AI Assist style) */}
        <button
          type="button"
          onClick={() => {
            setAutoEntryError(null);
            setIsAutoEntryOpen(true);
          }}
          className="w-full flex items-center gap-3 p-3 rounded-2xl bg-gradient-to-r from-emerald-600/20 via-teal-600/15 to-emerald-700/15 hover:from-emerald-600/30 hover:to-emerald-700/25 border border-emerald-500/45 transition-all cursor-pointer text-left active:scale-[0.99] group"
        >
          <div className="w-10 h-10 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-emerald-900/40">
            <Sparkles className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-white tracking-tight">অটো এন্ট্রি</span>
              <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-emerald-600 text-white leading-none">
                NEW
              </span>
            </div>
            <p className="text-xs text-emerald-100/80 mt-0.5 truncate">
              স্ক্রিনশট বা লেখা পেস্ট করুন — এক ক্লিকেই ফর্ম পূরণ হবে
            </p>
          </div>
          <ChevronRight className="w-5 h-5 text-emerald-300 group-hover:translate-x-0.5 transition-transform shrink-0" />
        </button>

        {autoEntrySuccess && (
          <div className="flex items-start gap-2 p-2.5 rounded-xl bg-emerald-500/12 border border-emerald-500/35 text-emerald-200 text-xs">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span className="flex-1">{autoEntrySuccess}</span>
            <button
              type="button"
              onClick={() => setAutoEntrySuccess(null)}
              className="text-emerald-300/80 hover:text-white cursor-pointer"
              aria-label="বন্ধ করুন"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-3.5">
          {validationError && (
            <div className="flex items-center gap-2 p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs animate-shake">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{validationError}</span>
            </div>
          )}

          {/* Target E-commerce Website Selector */}
          <div>
            <label className="block text-xs font-semibold text-gray-300 mb-1 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-cyan-400" />
              <span>কোন ওয়েবসাইটে পাঠাবেন (WooCommerce স্টোর):</span>
            </label>
            {websiteOptions.length > 0 ? (
              <select
                value={selectedSiteId || websiteOptions[0]?.id || ''}
                onChange={(e) => setSelectedSiteId(e.target.value)}
                className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-cyan-200 focus:outline-none focus:border-pink-500 font-semibold"
              >
                {websiteOptions.map((site) => (
                  <option key={site.id} value={site.id}>
                    {site.name ? `${site.name} (${site.url})` : site.url}
                  </option>
                ))}
              </select>
            ) : (
              <div className="w-full bg-[#1b1e2c]/60 border border-[#2f354e] rounded-lg px-3 py-2 text-xs text-gray-400">
                কোনো WooCommerce ওয়েবসাইট যুক্ত নেই (সেটিংস থেকে ওয়েবসাইট যুক্ত করলে এখানে সিলেক্ট করতে পারবেন)
              </div>
            )}
          </div>

          {/* Real-time Date & Time (Column A) */}
          <div>
            <label className="block text-xs font-semibold text-gray-300 mb-1 flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-pink-400" />
                <span>তারিখ ও সময় (Column A):</span>
              </span>
              <span className="text-[10px] text-emerald-400 font-mono bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                রিয়েলটাইম অটো সিলেক্ট
              </span>
            </label>
            <input
              type="text"
              value={orderDateTime}
              onChange={(e) => setOrderDateTime(e.target.value)}
              placeholder="M/D/YYYY HH:mm:ss"
              required
              className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-pink-300 focus:outline-none focus:border-pink-500 font-mono"
            />
          </div>

          {/* Customer Name (Col F) */}
          <div>
            <label className="block text-xs font-semibold text-gray-300 mb-1">
              গ্রাহকের নাম (Column F):
            </label>
            <input
              type="text"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              placeholder="গ্রাহকের নাম লিখুন"
              required
              className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500"
            />
          </div>

          {/* Customer Phone (Col C) */}
          <div>
            <label className="block text-xs font-semibold text-gray-300 mb-1">
              ফোন নম্বর (Column C):
            </label>
            <input
              type="text"
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
              placeholder="01XXXXXXXXX"
              required
              className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500 font-mono"
            />
          </div>

          {/* Customer Address (Col B) */}
          <div>
            <label className="block text-xs font-semibold text-gray-300 mb-1">
              ডেলিভারি ঠিকানা (Column B):
            </label>
            <textarea
              value={customerAddress}
              onChange={(e) => setCustomerAddress(e.target.value)}
              placeholder="সম্পূর্ণ ডেলিভারি ঠিকানা..."
              rows={2}
              required
              className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500 resize-none"
            />
          </div>

          {/* Grid: Price (Col D) & Quantity (Col N) */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-300 mb-1">
                মোট মূল্য / COD (Col D):
              </label>
              <input
                type="number"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                min={0}
                className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500 font-mono font-bold"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-300 mb-1">
                অর্ডার পরিমাণ (Col N):
              </label>
              <div className="flex items-center bg-[#1b1e2c] border border-[#2f354e] rounded-lg overflow-hidden focus-within:border-pink-500">
                <button
                  type="button"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  disabled={quantity <= 1}
                  className="px-3 py-2 text-gray-300 hover:text-white hover:bg-[#252a3d] disabled:opacity-30 transition-colors cursor-pointer active:scale-95 flex items-center justify-center"
                  title="পরিমাণ কমান"
                >
                  <Minus className="w-4 h-4" />
                </button>
                <input
                  type="number"
                  value={quantity}
                  onChange={(e) => setQuantity(Math.max(1, Number(e.target.value)))}
                  min={1}
                  className="w-full bg-transparent py-2 text-center text-base sm:text-sm text-white focus:outline-none font-mono font-bold [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
                <button
                  type="button"
                  onClick={() => setQuantity((q) => q + 1)}
                  className="px-3 py-2 text-gray-300 hover:text-white hover:bg-[#252a3d] transition-colors cursor-pointer active:scale-95 flex items-center justify-center"
                  title="পরিমাণ বাড়ান"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>

          {/* Grid: Product Select & Order Source (Col I) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-300 mb-1 flex items-center gap-1.5">
                <Package className="w-3.5 h-3.5 text-pink-400" />
                <span>প্রোডাক্ট নির্বাচন করুন:</span>
              </label>
              <select
                value={selectedProductId}
                onChange={(e) => setSelectedProductId(e.target.value)}
                className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500 font-semibold"
              >
                {availableProducts.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {!isNoSellect && (
                <p className="text-[10px] text-emerald-400/90 mt-1">
                  অর্ডারটি সরাসরি &quot;{chosenProduct.name}&quot;-এর ম্যানুয়ালি অ্যাড অংশে যুক্ত হবে।
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-300 mb-1">
                অর্ডার সোর্স (Column I):
              </label>
              <select
                value={source}
                onChange={(e) => setSource(e.target.value)}
                className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500"
              >
                {availableSources.map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Status (Col J) */}
          <div>
            <label className="block text-xs font-semibold text-gray-300 mb-1">
              অর্ডার স্ট্যাটাস (Column J):
            </label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as OrderStatus)}
              className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500 font-semibold"
            >
              {availableStatuses.map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
          </div>

          {/* Optional Order Note */}
          <div>
            <label className="block text-xs font-semibold text-gray-300 mb-1">
              অর্ডার নোট (ঐচ্ছিক):
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="অতিরিক্ত তথ্য বা কাস্টমার নোট..."
              className="w-full bg-[#1b1e2c] border border-[#2f354e] rounded-lg px-3 py-2 text-base sm:text-sm text-white focus:outline-none focus:border-pink-500"
            />
          </div>

          {/* Live JSON Payload Preview */}
          <div className="bg-[#0b0e16] border border-[#1e2538] rounded-xl p-3 space-y-1.5 mt-2">
            <div className="flex items-center justify-between text-[11px] font-mono">
              <span className="flex items-center gap-1.5 text-pink-400 font-semibold">
                <Code2 className="w-3.5 h-3.5" />
                <span>New Order JSON (Payload)</span>
              </span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-pink-500/10 text-pink-300 border border-pink-500/20 font-mono">
                action: &quot;new_order&quot;
              </span>
            </div>
            <pre className="text-[10px] font-mono text-emerald-300/90 bg-[#07090e] p-2 rounded-lg overflow-x-auto border border-[#151b2a] leading-tight select-all max-h-36">
              {JSON.stringify(
                {
                  action: 'new_order',
                  id: invoiceId || 'INV-0000',
                  date: orderDateTime.trim() || getRealTimeSheetDate(),
                  ...(chosenSite ? { website: chosenSite.name || chosenSite.url } : {}),
                  name: customerName.trim() || '(গ্রাহকের নাম)',
                  number: customerPhone.trim() || '01700000000',
                  address: customerAddress.trim() || 'ঢাকা',
                  price: Number(price) || 0,
                  quantity: Number(quantity) || 1,
                  product: isNoSellect ? 'No Sellect' : chosenProduct.name,
                  orderSource: source,
                  orderStatus: status,
                  ...(notes.trim() ? { notes: notes.trim() } : {}),
                  columnMValue: 'No Sellect',
                },
                null,
                2
              )}
            </pre>
            <p className="text-[10px] text-gray-400">
              {pluginActive
                ? 'সব লিখে কমপ্লিট বাটনে চাপলে সরাসরি আপনার নির্বাচিত WooCommerce ওয়েবসাইটে নতুন অর্ডার তৈরি হবে।'
                : 'সব লিখে কমপ্লিট বাটনে চাপলে স্বয়ংক্রিয়ভাবে এই JSON অবজেক্টটি শুধু ১ বার new_order হিসেবে গুগল শিট / ওয়েবহুকে সেন্ড হবে।'}
            </p>
          </div>

          {/* Footer Action Buttons */}
          <div className="flex items-center justify-between gap-2 pt-3 border-t border-[#232636]">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting || isLocalSubmitting}
              className="px-3.5 sm:px-4 py-2.5 rounded-xl bg-[#202434] hover:bg-[#2a3044] text-gray-300 text-xs font-semibold transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
            >
              বাতিল
            </button>
            <button
              type="submit"
              disabled={isSubmitting || isLocalSubmitting || !customerName.trim()}
              className="px-4 sm:px-5 py-2.5 rounded-xl bg-gradient-to-r from-pink-600 via-rose-600 to-pink-500 hover:from-pink-500 hover:to-rose-500 text-white text-xs font-bold shadow-lg shadow-pink-600/30 flex items-center gap-1.5 sm:gap-2 transition-all cursor-pointer disabled:opacity-50 active:scale-95 ml-auto"
            >
              {isSubmitting || isLocalSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{pluginActive ? 'WooCommerce-এ অর্ডার সেভ হচ্ছে...' : 'নতুন অর্ডার JSON পাঠানো হচ্ছে...'}</span>
                </>
              ) : (
                <>
                  <Send className="w-4 h-4" />
                  <span>{pluginActive ? 'অর্ডার তৈরি ও WooCommerce-এ পাঠান' : 'কমপ্লিট ও ১ বার নতুন অর্ডার JSON সেন্ড করুন'}</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Auto Entry Modal (Paste Text / Screenshot Extractor) */}
      {isAutoEntryOpen && (
        <div
          className="fixed inset-0 z-[60] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
          onClick={(e) => {
            e.stopPropagation();
            if (!isExtracting) setIsAutoEntryOpen(false);
          }}
        >
          <div
            className="w-full max-w-md bg-white text-slate-900 rounded-2xl shadow-2xl overflow-hidden animate-fadeIn"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Emerald/Teal Header matching screenshot */}
            <div className="bg-emerald-600 bg-gradient-to-r from-emerald-600 to-teal-500 px-4 py-3.5 flex items-center gap-3 text-white">
              <div className="w-9 h-9 rounded-full bg-white/20 flex items-center justify-center shrink-0">
                <Sparkles className="w-5 h-5 text-white" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-base font-bold leading-tight text-white">অটো এন্ট্রি</h3>
                <p className="text-xs text-emerald-50 mt-0.5">
                  স্ক্রিনশট বা লেখা থেকে অর্ডার ফর্ম পূরণ করুন
                </p>
              </div>
              <button
                type="button"
                onClick={() => !isExtracting && setIsAutoEntryOpen(false)}
                disabled={isExtracting}
                className="w-8 h-8 rounded-full bg-white/15 hover:bg-white/25 flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50"
                aria-label="বন্ধ করুন"
              >
                <X className="w-4 h-4 text-white" />
              </button>
            </div>

            <div className="p-4 space-y-3.5 bg-white">
              {/* Segmented Tabs: Paste text | Screenshot */}
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-100 border border-slate-200/70">
                <button
                  type="button"
                  onClick={() => {
                    setAutoEntryTab('text');
                    setAutoEntryError(null);
                  }}
                  className={`flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
                    autoEntryTab === 'text'
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <FileText className="w-4 h-4" />
                  <span>টেক্সট পেস্ট</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAutoEntryTab('screenshot');
                    setAutoEntryError(null);
                  }}
                  className={`flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
                    autoEntryTab === 'screenshot'
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ImageIcon className="w-4 h-4" />
                  <span>স্ক্রিনশট</span>
                </button>
              </div>

              {autoEntryTab === 'text' ? (
                <div className="space-y-1.5">
                  <label className="block text-xs sm:text-sm font-bold text-slate-800">
                    অর্ডার মেসেজ বা এক্সেলের লেখা পেস্ট করুন
                  </label>
                  <textarea
                    value={autoEntryText}
                    onChange={(e) => {
                      setAutoEntryText(e.target.value.slice(0, 10000));
                      if (autoEntryError) setAutoEntryError(null);
                    }}
                    rows={7}
                    maxLength={10000}
                    placeholder={
                      'Name: Md. Karim\nPhone: 01XXXXXXXXX\nAddress: House 12, Road 4, Dhanmondi, Dhaka\nCOD: 1200\nProduct: Cotton t-shirt (M)'
                    }
                    className="w-full rounded-xl border border-slate-300 bg-slate-50/70 px-3 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#0ea87e] focus:ring-2 focus:ring-[#0ea87e]/20 resize-none"
                    autoFocus
                  />
                  <div className="text-[11px] text-slate-500 font-mono">
                    {autoEntryText.length} / 10000
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <label className="block text-xs sm:text-sm font-bold text-slate-800">
                    অর্ডার স্ক্রিনশট আপলোড বা পেস্ট করুন
                  </label>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      void handleScreenshotSelected(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                  {autoEntryImage ? (
                    <div className="relative rounded-xl border border-slate-200 bg-slate-50 p-2">
                      <img
                        src={autoEntryImage.previewUrl}
                        alt="অর্ডার স্ক্রিনশট প্রিভিউ"
                        className="w-full max-h-56 object-contain rounded-lg bg-white"
                      />
                      <div className="mt-2 flex items-center justify-between gap-2 px-1">
                        <span className="text-xs text-slate-600 truncate">
                          {autoEntryImage.fileName}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            className="px-2.5 py-1 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-semibold cursor-pointer"
                          >
                            পরিবর্তন
                          </button>
                          <button
                            type="button"
                            onClick={() => setAutoEntryImage(null)}
                            className="p-1 rounded-lg bg-rose-100 hover:bg-rose-200 text-rose-600 cursor-pointer"
                            title="ছবি সরান"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div
                      onClick={() => fileInputRef.current?.click()}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        void handleScreenshotSelected(e.dataTransfer.files?.[0]);
                      }}
                      className="flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-emerald-300 bg-emerald-50/60 hover:bg-emerald-50 px-4 py-10 text-center cursor-pointer transition-colors"
                    >
                      <div className="w-11 h-11 rounded-full bg-[#0ea87e]/15 text-[#0ea87e] flex items-center justify-center">
                        <Upload className="w-5 h-5" />
                      </div>
                      <p className="text-sm font-semibold text-slate-800">
                        স্ক্রিনশট নির্বাচন করতে এখানে ট্যাপ করুন
                      </p>
                      <p className="text-xs text-slate-500">
                        অথবা ছবি ড্র্যাগ/ড্রপ করুন কিংবা সরাসরি Ctrl+V দিয়ে পেস্ট করুন
                      </p>
                    </div>
                  )}
                </div>
              )}

              {autoEntryError && (
                <div className="flex items-start gap-2 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                  <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                  <span>{autoEntryError}</span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={handleAutoExtract}
                  disabled={
                    isExtracting ||
                    (autoEntryTab === 'text' ? !autoEntryText.trim() : !autoEntryImage)
                  }
                  className="py-2.5 px-4 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 hover:from-emerald-700 hover:to-teal-600 text-white text-sm font-bold shadow-md flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-50 active:scale-[0.98]"
                >
                  {isExtracting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>এক্সট্রাক্ট হচ্ছে...</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      <span>এক্সট্রাক্ট</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setIsAutoEntryOpen(false)}
                  disabled={isExtracting}
                  className="py-2.5 px-4 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 text-sm font-bold transition-colors cursor-pointer disabled:opacity-50 active:scale-[0.98]"
                >
                  বাতিল
                </button>
              </div>
              <p className="text-[10px] text-slate-400 text-center">
                লেখা ইংরেজি বা বাংলা যেভাবে আছে ঠিক সেভাবেই বসবে। সাবমিট করার আগে তথ্যগুলো একবার মিলিয়ে নিন।
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
