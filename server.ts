import 'dotenv/config';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '15mb' })); // some couriers post form data

  const configPath = path.resolve(__dirname, 'src/config/appConfig.json');

  // Read config endpoint
  app.get('/api/config', (_req, res) => {
    try {
      if (fs.existsSync(configPath)) {
        const data = fs.readFileSync(configPath, 'utf-8');
        return res.json(JSON.parse(data));
      }
    } catch (e) {
      console.error('Error reading appConfig.json:', e);
    }
    return res.json({
      spreadsheetId: '1Mt_gbSR3p7hvTGgQ5fXq5MjlECwbKiQGfwPvRkOIXVo',
      appsScriptUrl: 'https://script.google.com/macros/s/AKfycbxMRclYJPcwLfyqNsGkMJoC-foY321YO9V-WBRJnCT2dNsOZHxDpEEPt6MBqTNDBP6iUg/exec',
      orderSheetTab: 'Sheet2',
    });
  });

  // Save config endpoint - permanently writes to src/config/appConfig.json and src/services/sheets.ts
  app.post('/api/save-config', (req, res) => {
    try {
      const { spreadsheetId, appsScriptUrl, orderSheetTab, pluginUrl, pluginSites } = req.body;
      let currentConfig: any = {};
      if (fs.existsSync(configPath)) {
        try {
          currentConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        } catch {}
      }

      const sanitizedPluginSites = Array.isArray(pluginSites)
        ? pluginSites
            .map((s: any, idx: number) => ({
              id: String(s?.id || `site-${idx + 1}`),
              name: String(s?.name || '').trim(),
              url: String(s?.url || '').trim().replace(/\/+$/, ''),
            }))
            .filter((s: any) => s.url || s.name)
        : currentConfig.pluginSites;

      const updated = {
        spreadsheetId:
          spreadsheetId !== undefined && spreadsheetId !== null
            ? String(spreadsheetId).trim()
            : currentConfig.spreadsheetId || '',
        appsScriptUrl:
          appsScriptUrl !== undefined && appsScriptUrl !== null
            ? String(appsScriptUrl).trim()
            : currentConfig.appsScriptUrl || '',
        orderSheetTab:
          orderSheetTab !== undefined && orderSheetTab !== null
            ? String(orderSheetTab).trim()
            : currentConfig.orderSheetTab || 'Sheet2',
        pluginUrl:
          pluginUrl !== undefined && pluginUrl !== null
            ? String(pluginUrl).trim()
            : currentConfig.pluginUrl || '',
        ...(sanitizedPluginSites !== undefined ? { pluginSites: sanitizedPluginSites } : {}),
        updatedAt: new Date().toISOString(),
      };

      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(updated, null, 2), 'utf-8');

      // Also permanently update default constants in src/services/sheets.ts
      const sheetsFilePath = path.resolve(__dirname, 'src/services/sheets.ts');
      if (fs.existsSync(sheetsFilePath)) {
        let sheetsCode = fs.readFileSync(sheetsFilePath, 'utf-8');
        if (updated.spreadsheetId) {
          sheetsCode = sheetsCode.replace(
            /export const DEFAULT_SPREADSHEET_ID = (appConfig\.spreadsheetId \|\| )?['"][^'"]+['"];/,
            `export const DEFAULT_SPREADSHEET_ID = appConfig.spreadsheetId || '${updated.spreadsheetId}';`
          );
        }
        if (updated.appsScriptUrl) {
          sheetsCode = sheetsCode.replace(
            /export const DEFAULT_APPS_SCRIPT_URL =\s*(appConfig\.appsScriptUrl \|\|\s*)?['"][^'"]+['"];/,
            `export const DEFAULT_APPS_SCRIPT_URL = appConfig.appsScriptUrl || '${updated.appsScriptUrl}';`
          );
        }
        fs.writeFileSync(sheetsFilePath, sheetsCode, 'utf-8');
      }

      return res.json({
        success: true,
        config: updated,
        message: 'কনফিগ কোডে স্থায়ীভাবে সংরক্ষণ করা হয়েছে',
      });
    } catch (err: any) {
      console.error('Failed to write appConfig.json and sheets.ts:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  const courierConfigPath = path.resolve(__dirname, 'src/config/courierConfig.json');

  // Read saved courier configurations
  app.get('/api/couriers/config', (_req, res) => {
    try {
      if (fs.existsSync(courierConfigPath)) {
        const data = JSON.parse(fs.readFileSync(courierConfigPath, 'utf-8'));
        return res.json({ success: true, couriers: Array.isArray(data?.couriers) ? data.couriers : [] });
      }
    } catch (e) {
      console.error('Error reading courierConfig.json:', e);
    }
    return res.json({ success: true, couriers: [] });
  });

  // Save courier configurations
  app.post('/api/couriers/config', (req, res) => {
    try {
      const couriers = Array.isArray(req.body?.couriers) ? req.body.couriers : [];
      fs.mkdirSync(path.dirname(courierConfigPath), { recursive: true });
      fs.writeFileSync(
        courierConfigPath,
        JSON.stringify({ couriers, updatedAt: new Date().toISOString() }, null, 2),
        'utf-8'
      );
      return res.json({ success: true, couriers });
    } catch (err: any) {
      console.error('Failed to save courierConfig.json:', err);
      return res.status(500).json({ success: false, error: err?.message || 'Failed to save courier config' });
    }
  });

  // Helper: normalize Bangladesh phone numbers to 11 digits starting with 01
  const normalizeBdPhone = (raw: string): string => {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.startsWith('880') && digits.length >= 13) {
      return `0${digits.slice(3, 13)}`;
    }
    if (digits.length === 10 && digits.startsWith('1')) {
      return `0${digits}`;
    }
    return digits.slice(-11);
  };

  const safeJsonFetch = async (url: string, options: RequestInit) => {
    const response = await fetch(url, options);
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { ok: response.ok, status: response.status, json, text };
  };

  // Direct Courier API Dispatch Proxy (Steadfast, Pathao, RedX, Carrybee, Custom)
  app.post('/api/courier/send', async (req, res) => {
    try {
      const courier = req.body?.courier;
      const orders = Array.isArray(req.body?.orders) ? req.body.orders : [];

      if (!courier || !courier.provider) {
        return res.status(400).json({ success: false, results: [], errors: ['কুরিয়ার তথ্য পাওয়া যায়নি'] });
      }
      if (orders.length === 0) {
        return res.status(400).json({ success: false, results: [], errors: ['কোনো অর্ডার সিলেক্ট করা হয়নি'] });
      }

      const creds = courier.credentials || {};
      const provider = String(courier.provider).toLowerCase();
      const sandbox = Boolean(courier.sandbox);
      const results: any[] = [];
      const errors: string[] = [];

      // Pre-authenticate / resolve store for Pathao, RedX, Carrybee once per batch
      let pathaoToken = '';
      let pathaoBase = sandbox ? 'https://courier-api-sandbox.pathao.com' : 'https://api-hermes.pathao.com';
      let pathaoStoreId = Number(creds.storeId) || 0;

      if (provider === 'pathao') {
        if (!creds.clientId || !creds.clientSecret || !creds.username || !creds.password) {
          return res.status(400).json({
            success: false,
            results: [],
            errors: ['Pathao-এর Client ID, Client Secret, Username ও Password সেভ করুন'],
          });
        }
        const tokRes = await safeJsonFetch(`${pathaoBase}/aladdin/api/v1/issue-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            client_id: String(creds.clientId).trim(),
            client_secret: String(creds.clientSecret).trim(),
            username: String(creds.username).trim(),
            password: String(creds.password).trim(),
            grant_type: 'password',
          }),
        });
        pathaoToken = tokRes.json?.access_token || '';
        if (!tokRes.ok || !pathaoToken) {
          const msg = tokRes.json?.message || tokRes.json?.error || `Pathao টোকেন ত্রুটি (HTTP ${tokRes.status})`;
          return res.status(400).json({ success: false, results: [], errors: [msg] });
        }
        if (!pathaoStoreId) {
          const stRes = await safeJsonFetch(`${pathaoBase}/aladdin/api/v1/stores`, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${pathaoToken}`,
              Accept: 'application/json',
            },
          });
          const stores = stRes.json?.data?.data || stRes.json?.data || [];
          if (Array.isArray(stores) && stores.length > 0) {
            pathaoStoreId = Number(stores[0].store_id || stores[0].id || 0);
          }
        }
      }

      let redxBase = sandbox ? 'https://sandbox.redx.com.bd/v1.0.0-beta' : 'https://openapi.redx.com.bd/v1.0.0-beta';
      let redxToken = String(creds.accessToken || '').replace(/^Bearer\s+/i, '').trim();
      let redxStoreId = Number(creds.pickupStoreId) || 0;
      let redxAreas: any[] = [];

      if (provider === 'redx') {
        if (!redxToken) {
          return res.status(400).json({
            success: false,
            results: [],
            errors: ['RedX Access Token সেভ করুন'],
          });
        }
        if (!redxStoreId) {
          for (const ep of [`${redxBase}/pickup/stores`, `${redxBase}/pickupstore/v1.0.0-beta/stores`]) {
            try {
              const stRes = await safeJsonFetch(ep, {
                method: 'GET',
                headers: { 'API-ACCESS-TOKEN': `Bearer ${redxToken}` },
              });
              const list = stRes.json?.pickup_stores || stRes.json?.data || [];
              if (Array.isArray(list) && list.length > 0) {
                redxStoreId = Number(list[0].id || list[0].store_id || 0);
                break;
              }
            } catch {}
          }
        }
        if (!creds.defaultAreaId) {
          try {
            const arRes = await safeJsonFetch(`${redxBase}/areas`, {
              method: 'GET',
              headers: { 'API-ACCESS-TOKEN': `Bearer ${redxToken}` },
            });
            if (Array.isArray(arRes.json?.areas)) {
              redxAreas = arRes.json.areas;
            }
          } catch {}
        }
      }

      const carrybeeBase = String(
        creds.baseUrl || (sandbox ? 'https://sandbox.carrybee.com' : 'https://developers.carrybee.com')
      )
        .trim()
        .replace(/\/+$/, '');
      let carrybeeStoreId = String(creds.storeId || '').trim();
      let carrybeeCities: any[] = [];

      if (provider === 'carrybee') {
        if (!creds.clientId || !creds.clientSecret || !creds.clientContext) {
          return res.status(400).json({
            success: false,
            results: [],
            errors: ['Carrybee-এর Client ID, Client Secret ও Client Context সেভ করুন'],
          });
        }
        const cbHeaders = {
          'Client-ID': String(creds.clientId).trim(),
          'Client-Secret': String(creds.clientSecret).trim(),
          'Client-Context': String(creds.clientContext).trim(),
          Accept: 'application/json',
        };
        if (!carrybeeStoreId) {
          for (const ep of [`${carrybeeBase}/api/v2/stores`, `${carrybeeBase}/v2/stores`]) {
            try {
              const stRes = await safeJsonFetch(ep, { method: 'GET', headers: cbHeaders });
              const list = stRes.json?.data?.stores || stRes.json?.stores || stRes.json?.data || [];
              if (Array.isArray(list) && list.length > 0) {
                carrybeeStoreId = String(list[0].id || list[0].store_id || '');
                if (carrybeeStoreId) break;
              }
            } catch {}
          }
        }
        if (!creds.cityId) {
          try {
            const cRes = await safeJsonFetch(`${carrybeeBase}/api/v2/cities`, {
              method: 'GET',
              headers: cbHeaders,
            });
            const list = cRes.json?.data?.cities || cRes.json?.cities || cRes.json?.data || [];
            if (Array.isArray(list)) carrybeeCities = list;
          } catch {}
        }
      }

      const formatRecipientWithInvoice = (customerName: string, invValue: string): string => {
        const cleanName = String(customerName || 'Customer').trim() || 'Customer';
        const cleanInv = String(invValue || '').replace(/^#/, '').trim();
        if (!cleanInv) return cleanName.slice(0, 100);
        const suffix = ` (${cleanInv})`;
        if (cleanName.toLowerCase().endsWith(suffix.toLowerCase())) {
          return cleanName.slice(0, 100);
        }
        const maxBase = Math.max(8, 100 - suffix.length);
        return `${cleanName.slice(0, maxBase).trim()}${suffix}`.slice(0, 100);
      };

      for (const order of orders) {
        const rawOrderId = String(order.id || `ORD-${Date.now()}`).replace(/^#/, '').trim();
        const customInvoice = String(order.invoice || '').trim();
        const invoice = customInvoice || rawOrderId;
        const rawName = String(order.customerName || 'Customer').trim();
        const recipientWithInvoice = formatRecipientWithInvoice(rawName, invoice);
        const phone = normalizeBdPhone(String(order.customerPhone || ''));
        const address = String(order.customerAddress || 'Dhaka, Bangladesh').trim();
        const codAmount = Math.max(0, Math.round(Number(order.amount || 0)));
        const quantity = Math.max(1, Math.round(Number(order.quantity || 1)));
        const productDesc = String(order.product || 'Parcel').trim();
        const notes = String(order.notes || '').trim();

        try {
          if (provider === 'steadfast') {
            if (!creds.apiKey || !creds.secretKey) {
              throw new Error('Steadfast API Key ও Secret Key সেভ করুন');
            }
            const sendToSteadfast = async (sfInvoice: string) =>
              safeJsonFetch('https://portal.packzy.com/api/v1/create_order', {
                method: 'POST',
                headers: {
                  'Api-Key': String(creds.apiKey).trim(),
                  'Secret-Key': String(creds.secretKey).trim(),
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                },
                body: JSON.stringify({
                  invoice: sfInvoice,
                  recipient_name: formatRecipientWithInvoice(rawName, sfInvoice),
                  recipient_phone: phone,
                  recipient_address: address,
                  cod_amount: codAmount,
                  note: notes || productDesc,
                }),
              });

            const initialSfInvoice = customInvoice
              ? customInvoice
              : `${rawOrderId}-${Date.now().toString().slice(-4)}`;
            const sfRes = await sendToSteadfast(initialSfInvoice);
            const consignment = sfRes.json?.consignment || sfRes.json?.data;

            if (!sfRes.ok || sfRes.json?.status === 400 || !consignment) {
              const errMsg =
                sfRes.json?.message ||
                (sfRes.json?.errors ? JSON.stringify(sfRes.json.errors) : '') ||
                `Steadfast HTTP ${sfRes.status}`;
              throw new Error(errMsg);
            }
            const code = String(consignment.consignment_id || consignment.tracking_code || '');
            results.push({
              orderId: order.id,
              rowIndex: order.rowIndex,
              pluginSiteId: order.pluginSiteId,
              success: true,
              trackingCode: code,
              consignmentId: String(consignment.consignment_id || code),
              courierStatus: String(consignment.status || 'in_review'),
              courierName: courier.name || 'Steadfast',
            });
          } else if (provider === 'pathao') {
            const pRes = await safeJsonFetch(`${pathaoBase}/aladdin/api/v1/orders`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${pathaoToken}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({
                ...(pathaoStoreId ? { store_id: pathaoStoreId } : {}),
                merchant_order_id: invoice,
                recipient_name: recipientWithInvoice,
                recipient_phone: phone,
                recipient_address: address.length >= 10 ? address : `${address}, Bangladesh`,
                delivery_type: 48,
                item_type: 2,
                special_instruction: notes || undefined,
                item_quantity: quantity,
                item_weight: '0.5',
                item_description: productDesc,
                amount_to_collect: codAmount,
              }),
            });
            const consignmentId =
              pRes.json?.data?.consignment_id ||
              pRes.json?.consignment_id ||
              pRes.json?.data?.invoice_id;
            if (!pRes.ok || !consignmentId) {
              const errMsg =
                pRes.json?.message ||
                (pRes.json?.errors ? JSON.stringify(pRes.json.errors) : '') ||
                `Pathao HTTP ${pRes.status}`;
              throw new Error(errMsg);
            }
            results.push({
              orderId: order.id,
              rowIndex: order.rowIndex,
              pluginSiteId: order.pluginSiteId,
              success: true,
              trackingCode: String(consignmentId),
              consignmentId: String(consignmentId),
              courierStatus: 'in_review',
              courierName: courier.name || 'Pathao',
            });
          } else if (provider === 'redx') {
            let areaId = Number(creds.defaultAreaId) || 0;
            let areaName = String(creds.defaultAreaName || '').trim();
            if (!areaId && redxAreas.length > 0) {
              const addrLower = address.toLowerCase();
              const matched =
                redxAreas.find((a: any) => addrLower.includes(String(a.name || '').toLowerCase())) ||
                redxAreas.find((a: any) => addrLower.includes(String(a.district_name || '').toLowerCase())) ||
                redxAreas.find((a: any) => String(a.district_name || '').toLowerCase() === 'dhaka') ||
                redxAreas[0];
              if (matched) {
                areaId = Number(matched.id || 0);
                areaName = String(matched.name || 'Dhaka');
              }
            }
            const rRes = await safeJsonFetch(`${redxBase}/parcel`, {
              method: 'POST',
              headers: {
                'API-ACCESS-TOKEN': `Bearer ${redxToken}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({
                customer_name: recipientWithInvoice,
                customer_phone: phone,
                ...(areaId ? { delivery_area_id: areaId } : {}),
                ...(areaName ? { delivery_area: areaName } : {}),
                customer_address: address,
                merchant_invoice_id: invoice,
                cash_collection_amount: codAmount,
                parcel_weight: 500,
                value: codAmount,
                ...(redxStoreId ? { pickup_store_id: redxStoreId } : {}),
                instruction: notes || productDesc,
              }),
            });
            const trackingId =
              rRes.json?.tracking_id || rRes.json?.data?.tracking_id || rRes.json?.parcel?.tracking_id;
            if (!rRes.ok || !trackingId) {
              const errMsg =
                rRes.json?.message ||
                rRes.json?.error ||
                (rRes.json?.errors ? JSON.stringify(rRes.json.errors) : '') ||
                `RedX HTTP ${rRes.status}`;
              throw new Error(errMsg);
            }
            results.push({
              orderId: order.id,
              rowIndex: order.rowIndex,
              pluginSiteId: order.pluginSiteId,
              success: true,
              trackingCode: String(trackingId),
              consignmentId: String(trackingId),
              courierStatus: 'in_review',
              courierName: courier.name || 'RedX',
            });
          } else if (provider === 'carrybee') {
            const cbHeaders = {
              'Client-ID': String(creds.clientId).trim(),
              'Client-Secret': String(creds.clientSecret).trim(),
              'Client-Context': String(creds.clientContext).trim(),
              'Content-Type': 'application/json',
              Accept: 'application/json',
            };

            let cityId = creds.cityId ? Number(creds.cityId) || creds.cityId : undefined;
            let zoneId = creds.zoneId ? Number(creds.zoneId) || creds.zoneId : undefined;
            if (!cityId && carrybeeCities.length > 0) {
              const addrLower = address.toLowerCase();
              const matchedCity =
                carrybeeCities.find((c: any) => addrLower.includes(String(c.name || '').toLowerCase())) ||
                carrybeeCities.find((c: any) => String(c.name || '').toLowerCase().includes('dhaka')) ||
                carrybeeCities[0];
              if (matchedCity) {
                cityId = matchedCity.id || matchedCity.city_id;
              }
            }
            if (cityId && !zoneId) {
              try {
                const zRes = await safeJsonFetch(`${carrybeeBase}/api/v2/cities/${cityId}/zones`, {
                  method: 'GET',
                  headers: cbHeaders,
                });
                const zones = zRes.json?.data?.zones || zRes.json?.zones || zRes.json?.data || [];
                if (Array.isArray(zones) && zones.length > 0) {
                  const addrLower = address.toLowerCase();
                  const matchedZone =
                    zones.find((z: any) => addrLower.includes(String(z.name || '').toLowerCase())) ||
                    zones[0];
                  zoneId = matchedZone.id || matchedZone.zone_id;
                }
              } catch {}
            }

            const cbPayload: Record<string, any> = {
              ...(carrybeeStoreId ? { store_id: carrybeeStoreId } : {}),
              merchant_order_id: invoice,
              delivery_type: 1,
              product_type: 1,
              recipient_phone: phone,
              recipient_name: recipientWithInvoice,
              recipient_address: address,
              ...(cityId ? { city_id: cityId } : {}),
              ...(zoneId ? { zone_id: zoneId } : {}),
              item_weight: 500,
              item_quantity: quantity,
              collectable_amount: codAmount,
              amount_to_collect: codAmount,
              product_description: productDesc,
              item_description: productDesc,
              note: notes || undefined,
            };

            let cbRes: any = null;
            for (const ep of [
              `${carrybeeBase}/api/v2/orders`,
              `${carrybeeBase}/v2/order/create`,
              `${carrybeeBase}/api/v2/order/create`,
            ]) {
              cbRes = await safeJsonFetch(ep, {
                method: 'POST',
                headers: cbHeaders,
                body: JSON.stringify(cbPayload),
              });
              if (cbRes.status !== 404) break;
            }

            const trackingId =
              cbRes?.json?.data?.consignment_id ||
              cbRes?.json?.data?.tracking_code ||
              cbRes?.json?.data?.order_id ||
              cbRes?.json?.consignment_id ||
              cbRes?.json?.tracking_code ||
              cbRes?.json?.data?.id;

            if (!cbRes?.ok || !trackingId) {
              const errMsg =
                cbRes?.json?.message ||
                cbRes?.json?.error ||
                (cbRes?.json?.errors ? JSON.stringify(cbRes.json.errors) : '') ||
                `Carrybee HTTP ${cbRes?.status || 500}`;
              throw new Error(errMsg);
            }

            results.push({
              orderId: order.id,
              rowIndex: order.rowIndex,
              pluginSiteId: order.pluginSiteId,
              success: true,
              trackingCode: String(trackingId),
              consignmentId: String(trackingId),
              courierStatus: 'in_review',
              courierName: courier.name || 'Carrybee',
            });
          } else if (provider === 'custom') {
            const webhookUrl = String(creds.webhookUrl || '').trim();
            if (!webhookUrl) {
              throw new Error('কাস্টম কুরিয়ারের Webhook / API URL সেভ করুন');
            }
            const cRes = await safeJsonFetch(webhookUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                ...(creds.apiKey ? { 'X-API-Key': String(creds.apiKey).trim() } : {}),
                ...(creds.secretKey ? { 'X-Secret-Key': String(creds.secretKey).trim() } : {}),
                ...(creds.accessToken ? { Authorization: `Bearer ${String(creds.accessToken).trim()}` } : {}),
              },
              body: JSON.stringify({
                courier: courier.name,
                code: creds.customCode || '',
                invoice,
                recipient_name: recipientWithInvoice,
                recipient_phone: phone,
                recipient_address: address,
                cod_amount: codAmount,
                quantity,
                product: productDesc,
                note: notes,
              }),
            });
            if (!cRes.ok) {
              throw new Error(cRes.json?.message || cRes.json?.error || `Custom API HTTP ${cRes.status}`);
            }
            const trackingId =
              cRes.json?.tracking_code ||
              cRes.json?.trackingCode ||
              cRes.json?.consignment_id ||
              cRes.json?.data?.consignment_id ||
              cRes.json?.data?.tracking_code ||
              `CB-${invoice}`;
            results.push({
              orderId: order.id,
              rowIndex: order.rowIndex,
              pluginSiteId: order.pluginSiteId,
              success: true,
              trackingCode: String(trackingId),
              consignmentId: String(trackingId),
              courierStatus: String(cRes.json?.status || 'in_review'),
              courierName: courier.name,
            });
          } else {
            throw new Error(`অজানা কুরিয়ার প্রোভাইডার: ${provider}`);
          }
        } catch (orderErr: any) {
          const msg = `#${invoice}: ${orderErr?.message || 'এন্ট্রি ব্যর্থ'}`;
          errors.push(msg);
          results.push({
            orderId: order.id,
            rowIndex: order.rowIndex,
            pluginSiteId: order.pluginSiteId,
            success: false,
            error: orderErr?.message || 'এন্ট্রি ব্যর্থ',
          });
        }
      }

      const anySuccess = results.some((r) => r.success);
      return res.json({
        success: anySuccess && errors.length === 0,
        results,
        errors,
      });
    } catch (err: any) {
      console.error('Courier dispatch proxy error:', err);
      return res.status(500).json({
        success: false,
        results: [],
        errors: [err?.message || 'কুরিয়ার এপিআই সংযোগ ত্রুটি'],
      });
    }
  });

  // WooCommerce Plugin Proxy (bypasses browser CORS/preflight/mixed-content & redirect issues for multi-site sync)
  const isBlockedHostname = (hostname: string): boolean => {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return true;
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
      return true;
    }
    // Block IPv4 private/loopback/link-local ranges
    const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a >= 224) return true;
    }
    // Block IPv6 loopback / unique-local / link-local
    if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) {
      return true;
    }
    return false;
  };

  app.post('/api/plugin-proxy', async (req, res) => {
    try {
      const baseUrlRaw = String(req.body?.baseUrl || '').trim().replace(/\/+$/, '');
      const pluginPathRaw = String(req.body?.path || '').trim().replace(/^\/+/, '');
      const apiKey = String(req.body?.apiKey || '').trim();
      const methodRaw = String(req.body?.method || 'GET').toUpperCase();
      const useRestRoute = Boolean(req.body?.useRestRoute);
      const bodyPayload = req.body?.body;
      const requestedTimeout = Number(req.body?.timeoutMs);
      const proxyTimeoutMs =
        Number.isFinite(requestedTimeout) && requestedTimeout > 0
          ? Math.min(65000, Math.max(5000, Math.round(requestedTimeout)))
          : 25000;

      const allowedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
      const method = allowedMethods.has(methodRaw) ? methodRaw : 'GET';

      if (!baseUrlRaw || !pluginPathRaw || !apiKey) {
        return res.status(400).json({ success: false, message: 'Missing baseUrl, path, or apiKey' });
      }

      let parsedBase: URL;
      try {
        parsedBase = new URL(/^https?:\/\//i.test(baseUrlRaw) ? baseUrlRaw : `https://${baseUrlRaw}`);
      } catch {
        return res.status(400).json({ success: false, message: 'Invalid website URL' });
      }

      if ((parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') || isBlockedHostname(parsedBase.hostname)) {
        return res.status(400).json({ success: false, message: 'Blocked or unsupported website URL' });
      }

      const cleanBase = parsedBase.toString().replace(/\/+$/, '');
      let targetUrl: string;
      if (useRestRoute) {
        const qIdx = pluginPathRaw.indexOf('?');
        const routePart = qIdx >= 0 ? pluginPathRaw.slice(0, qIdx) : pluginPathRaw;
        const queryPart = qIdx >= 0 ? pluginPathRaw.slice(qIdx + 1) : '';
        targetUrl = `${cleanBase}/?rest_route=${encodeURIComponent(`/aibd/v1/${routePart}`)}${queryPart ? `&${queryPart}` : ''}`;
      } else {
        targetUrl = `${cleanBase}/wp-json/aibd/v1/${pluginPathRaw}`;
      }
      if (method === 'GET') {
        targetUrl += `${targetUrl.includes('?') ? '&' : '?'}_t=${Date.now()}`;
      }

      const headers: Record<string, string> = {
        Accept: 'application/json',
        'X-AIBD-Key': apiKey,
        'User-Agent': 'Mozilla/5.0 (compatible; MyBusinessDashboard/1.0)',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
      };
      const serializedBody =
        method !== 'GET' && bodyPayload !== undefined ? JSON.stringify(bodyPayload) : undefined;
      if (serializedBody !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      // Follow redirects manually so POST/PUT/DELETE keep method, body & X-AIBD-Key across www/https redirects
      let currentUrl = targetUrl;
      let upstreamRes: Response | null = null;
      for (let hop = 0; hop < 5; hop++) {
        const u = new URL(currentUrl);
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || isBlockedHostname(u.hostname)) {
          return res.status(400).json({ success: false, message: 'Blocked redirect target' });
        }
        upstreamRes = await fetch(currentUrl, {
          method,
          headers,
          body: serializedBody,
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(proxyTimeoutMs),
        });
        if ([301, 302, 303, 307, 308].includes(upstreamRes.status)) {
          const loc = upstreamRes.headers.get('location');
          if (!loc) break;
          currentUrl = new URL(loc, currentUrl).toString();
          continue;
        }
        break;
      }

      if (!upstreamRes) {
        return res.status(502).json({ success: false, message: 'No response from website' });
      }

      const text = await upstreamRes.text();
      const ct = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8';
      res.status(upstreamRes.status);
      if (ct.includes('application/json')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      } else {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      }
      return res.send(text);
    } catch (err: any) {
      return res.status(502).json({
        success: false,
        message: err?.name === 'TimeoutError' ? 'ওয়েবসাইট সাড়া দিতে দেরি করছে (Timeout)' : err?.message || 'ওয়েবসাইটে সংযোগ করা যায়নি',
      });
    }
  });

  // Server-side Gemini AI Auto-Entry order extractor (text / Excel paste / screenshot)
  const getGeminiClient = () => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return null;
    return new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  };

  app.post('/api/extract-order', async (req, res) => {
    try {
      const ai = getGeminiClient();
      if (!ai) {
        return res.status(500).json({
          success: false,
          error: 'GEMINI_API_KEY সেট করা নেই। অনুগ্রহ করে Settings > Secrets প্যানেলে API Key চেক করুন।',
        });
      }

      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const imageBase64Raw = typeof req.body?.imageBase64 === 'string' ? req.body.imageBase64.trim() : '';
      const imageMimeRaw = typeof req.body?.imageMimeType === 'string' ? req.body.imageMimeType.trim() : 'image/jpeg';
      const productOptionsRaw = Array.isArray(req.body?.products) ? req.body.products : [];

      if (!rawText && !imageBase64Raw) {
        return res.status(400).json({
          success: false,
          error: 'অনুগ্রহ করে অর্ডারের লেখা পেস্ট করুন অথবা একটি স্ক্রিনশট আপলোড করুন।',
        });
      }

      if (rawText.length > 10000) {
        return res.status(400).json({
          success: false,
          error: 'লেখা সর্বোচ্চ ১০,০০০ অক্ষরের মধ্যে রাখুন।',
        });
      }

      const safeProducts = productOptionsRaw
        .slice(0, 120)
        .map((p: any) => ({
          id: String(p?.id || '').trim(),
          name: String(p?.name || '').trim(),
          subNames: Array.isArray(p?.subNames)
            ? p.subNames.map((s: any) => String(s || '').trim()).filter(Boolean).slice(0, 30)
            : [],
        }))
        .filter((p: any) => p.id && p.name && p.id !== 'NO_SELLECT');

      const productCatalogText =
        safeProducts.length > 0
          ? safeProducts
              .map(
                (p: any) =>
                  `- ${p.name}${p.subNames.length > 0 ? ` (aliases: ${p.subNames.join(', ')})` : ''}`
              )
              .join('\n')
          : '(none)';

      const systemInstruction = [
        'You extract e-commerce customer order details from Bengali, English, Banglish, or mixed order messages, Excel/spreadsheet copied rows, or chat/order screenshots.',
        'STRICT VERBATIM RULE: Preserve customerName, customerAddress, productText, and notes in the EXACT original language, spelling, and script as written in the source (English stays English, Bengali stays Bengali, mixed stays mixed). Do NOT translate, transliterate, paraphrase, or remove details from the address.',
        'Convert Bengali digits (০-৯) to standard ASCII digits (0-9) ONLY for customerPhone, price, and quantity.',
        'For Bangladesh phone numbers, return a clean 11-digit number starting with 01 if present (e.g. +8801712345678 -> 01712345678).',
        'If multiple phone numbers appear, put the primary phone in customerPhone and keep extra phone numbers in notes.',
        'If the input mentions a product or variant that matches one of the allowed products (or its aliases), set matchedProductName to that EXACT allowed product name; otherwise leave matchedProductName as empty string "".',
        'Never invent missing fields: return "" for unknown strings, 0 for unknown price, and 1 for unknown quantity.',
      ].join('\n');

      const promptText = [
        rawText
          ? `Extract the order fields verbatim from this message / Excel text:\n---\n${rawText}\n---`
          : 'Extract the order fields verbatim from the attached screenshot.',
        '',
        'Allowed products list (match against name or aliases):',
        productCatalogText,
      ].join('\n');

      const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
      let interactionInput: any = promptText;

      if (imageBase64Raw) {
        const cleanBase64 = imageBase64Raw.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        if (!cleanBase64 || cleanBase64.length > 14 * 1024 * 1024) {
          return res.status(400).json({
            success: false,
            error: 'স্ক্রিনশটটি সঠিক নয় বা ফাইল সাইজ অনেক বড়।',
          });
        }
        const safeMime = allowedMimes.has(imageMimeRaw.toLowerCase())
          ? imageMimeRaw.toLowerCase()
          : 'image/jpeg';
        interactionInput = [
          {
            type: 'image',
            mime_type: safeMime,
            data: cleanBase64,
          },
          {
            type: 'text',
            text: promptText,
          },
        ];
      }

      const extractionSchema = {
        type: 'object',
        properties: {
          customerName: {
            type: 'string',
            description: 'Customer full name verbatim in original English/Bengali/mixed text. Empty string if missing.',
          },
          customerPhone: {
            type: 'string',
            description: 'Customer phone number using ASCII digits (01XXXXXXXXX). Empty string if missing.',
          },
          customerAddress: {
            type: 'string',
            description: 'Complete delivery address/details copied verbatim in original language/script without translating. Empty string if missing.',
          },
          price: {
            type: 'number',
            description: 'Total order/COD price as a number (0 if missing).',
          },
          quantity: {
            type: 'integer',
            description: 'Order quantity as a positive integer (1 if missing).',
          },
          productText: {
            type: 'string',
            description: 'Product/item text exactly as written in the input (empty string if missing).',
          },
          matchedProductName: {
            type: 'string',
            description: 'Exact name from the allowed products list if matched, otherwise empty string.',
          },
          notes: {
            type: 'string',
            description: 'Optional delivery note, alternative phone, or extra instructions verbatim (empty string if none).',
          },
        },
        required: [
          'customerName',
          'customerPhone',
          'customerAddress',
          'price',
          'quantity',
          'productText',
          'matchedProductName',
          'notes',
        ],
      };

      const callGemini = () =>
        ai.interactions.create({
          model: 'gemini-helium',
          input: interactionInput,
          system_instruction: systemInstruction,
          generation_config: { thinking_level: 'low' },
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: extractionSchema,
          },
        });

      let interaction;
      try {
        interaction = await callGemini();
      } catch (firstErr: any) {
        const status = Number(firstErr?.status || firstErr?.code || 0);
        if (status >= 500 || status === 503) {
          await new Promise((r) => setTimeout(r, 800));
          interaction = await callGemini();
        } else {
          throw firstErr;
        }
      }

      const rawOutput = interaction.output_text?.trim() || '{}';
      const parsed = JSON.parse(rawOutput);

      const toAsciiDigits = (v: string) =>
        v.replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));

      const cleanPhoneRaw = toAsciiDigits(String(parsed.customerPhone || '')).trim();
      const digitsOnly = cleanPhoneRaw.replace(/\D/g, '');
      let normalizedPhone = cleanPhoneRaw;
      if (digitsOnly.startsWith('880') && digitsOnly.length >= 13) {
        normalizedPhone = `0${digitsOnly.slice(3, 13)}`;
      } else if (digitsOnly.length === 10 && digitsOnly.startsWith('1')) {
        normalizedPhone = `0${digitsOnly}`;
      } else if (digitsOnly.length >= 10 && digitsOnly.length <= 13) {
        normalizedPhone = digitsOnly.slice(-11);
      }

      const priceNum = Number(toAsciiDigits(String(parsed.price ?? 0)).replace(/[^0-9.]/g, ''));
      const qtyNum = Math.floor(Number(toAsciiDigits(String(parsed.quantity ?? 1)).replace(/[^0-9]/g, '')));

      return res.json({
        success: true,
        data: {
          customerName: String(parsed.customerName || '').trim(),
          customerPhone: normalizedPhone,
          customerAddress: String(parsed.customerAddress || '').trim(),
          price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : 0,
          quantity: Number.isFinite(qtyNum) && qtyNum >= 1 ? qtyNum : 1,
          productText: String(parsed.productText || '').trim(),
          matchedProductName: String(parsed.matchedProductName || '').trim(),
          notes: String(parsed.notes || '').trim(),
        },
      });
    } catch (err: any) {
      console.error('Auto-entry extraction error:', err);
      const msg = String(err?.message || err || '');
      const status = Number(err?.status || 0);
      if (status === 403 || /PERMISSION_DENIED|API_KEY_INVALID/i.test(msg)) {
        return res.status(403).json({
          success: false,
          error: 'API Key সঠিক নয় অথবা অনুমতি নেই। Settings > Secrets প্যানেলে API Key যাচাই করুন।',
        });
      }
      if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg)) {
        return res.status(429).json({
          success: false,
          error: 'ফ্রি কোটা শেষ হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন অথবা Settings > Secrets-এ বিলিং চালু API Key দিন।',
        });
      }
      return res.status(500).json({
        success: false,
        error: msg ? `এক্সট্রাক্ট করা যায়নি: ${msg}` : 'তথ্য এক্সট্রাক্ট করা যায়নি। আবার চেষ্টা করুন।',
      });
    }
  });

  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(path.resolve(__dirname, 'dist'));
  if (isProd) {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist/index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

startServer();
