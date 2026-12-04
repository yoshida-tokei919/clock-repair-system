'use client'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { useAutoRefreshOnReturn } from '@/hooks/use-auto-refresh-on-return'
import { WorkTimerStartButton } from '@/components/work-time/WorkTimerStartButton'
import { Checkbox } from '@/components/ui/checkbox'
import type { OrderExclusionAction } from '@/lib/order-exclusion'
import type { toOrderListItem } from '@/lib/order-list-context'

type OrderRequest = {
  id: number
  updatedAt: string
  status: string
  quantity: number
  partNameJp: string
  partNameEn: string | null
  partRefs: string | null
  cousinsNumber: string | null
  searchWordJp: string | null
  searchWordEn: string | null
  orderedAt: string | null
  receivedAt: string | null
  procurementShippingMethodId: number | null
  expectedArrivalDate: string | null
  partType: ReturnType<typeof toOrderListItem>['partType']
  context: ReturnType<typeof toOrderListItem>['context']
  procurementShippingMethod: { id: number; name: string; carrierName: string | null; manualTransitLeadDays: number | null; isActive: boolean } | null
  supplier: { name: string } | null
  repair: { id: number; inquiryNumber: string; customer: { name: string } } | null
  partsMaster: {
    nameJp: string
    nameEn: string | null
    partRefs: string | null
    cousinsNumber: string | null
  } | null
}

const SEARCH_SITES = [
  { name: 'Cousins', url: (en: string) => `https://www.cousinsuk.com/search/products?q=${encodeURIComponent(en)}`, lang: 'en' },
  { name: 'eBay', url: (en: string) => `https://www.ebay.com/sch/?_nkw=${encodeURIComponent(en)}`, lang: 'en' },
  { name: 'AliExpress', url: (en: string) => `https://www.aliexpress.com/wholesale?SearchText=${encodeURIComponent(en)}`, lang: 'en' },
  { name: 'ヤフオク', url: (_: string, jp: string) => `https://auctions.yahoo.co.jp/search?p=${encodeURIComponent(jp)}`, lang: 'jp' },
  { name: 'メルカリ', url: (_: string, jp: string) => `https://www.mercari.com/jp/search/?keyword=${encodeURIComponent(jp)}`, lang: 'jp' },
  { name: '楽天', url: (_: string, jp: string) => `https://search.rakuten.co.jp/search/mall/${encodeURIComponent(jp)}`, lang: 'jp' },
  { name: 'Yショッピング', url: (_: string, jp: string) => `https://shopping.yahoo.co.jp/search?p=${encodeURIComponent(jp)}`, lang: 'jp' },
]

const STATUS_LABEL: Record<string, string> = {
  pending: '発注リスト追加済み',
  ordered: '注文済み',
  received: '入荷済み',
  excluded: '発注不要',
  exclusion_restored: '復元済み',
  exclusion_resolved: '発注不要の適用終了',
}

const STATUS_COLOR: Record<string, string> = {
  pending: 'bg-yellow-100 text-yellow-700',
  ordered: 'bg-blue-100 text-blue-700',
  received: 'bg-green-100 text-green-700',
}

export default function OrdersPage() {
  const [orders, setOrders] = useState<OrderRequest[]>([])
  const [shippingMethods, setShippingMethods] = useState<Array<{ id: number; name: string; isActive: boolean }>>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [savingId, setSavingId] = useState<number | null>(null)
  const [history, setHistory] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [changingExclusion, setChangingExclusion] = useState(false)
  useAutoRefreshOnReturn()

  const fetchOrders = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    try {
      const res = await fetch(history ? '/api/orders?history=excluded' : '/api/orders', { cache: 'no-store', signal })
      if (!res.ok) throw new Error('発注一覧を読み込めませんでした。')
      setOrders(await res.json())
    } catch (err) {
      if (!signal?.aborted) {
        setOrders([])
        setError(err instanceof Error ? err.message : '発注一覧を読み込めませんでした。')
      }
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [history])

  useEffect(() => {
    const controller = new AbortController()
    void fetchOrders(controller.signal)
    return () => controller.abort()
  }, [fetchOrders])

  useEffect(() => {
    fetch('/api/settings/procurement').then(async res => {
      if (!res.ok) throw new Error('配送方法を読み込めませんでした。')
      return res.json()
    }).then(data => setShippingMethods(data.shippingMethods)).catch(err => setError(err.message))
  }, [])

  const updateOrder = async (id: number, body: { status?: string; procurementShippingMethodId?: number | null }) => {
    setError(null)
    setSavingId(id)
    try {
      const res = await fetch(`/api/orders/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || '発注を更新できませんでした。')
      }
      await fetchOrders()
    } catch (err) {
      setError(err instanceof Error ? err.message : '発注を更新できませんでした。')
    } finally {
      setSavingId(null)
    }
  }

  const updateStatus = async (order: OrderRequest, status: string) => {
    await updateOrder(order.id, status === 'ordered'
      ? { status, procurementShippingMethodId: order.procurementShippingMethodId }
      : { status })
  }

  const pending = orders.filter(order => order.status === 'pending')
  const checkedRows = pending.filter(order => selected.has(order.id))
  const busy = loading || changingExclusion || savingId !== null

  const changeExclusion = async (action: OrderExclusionAction, rows: OrderRequest[]) => {
    const message = action === 'exclude'
      ? '選択した部品を発注不要とし、部品の準備が完了したものとして扱います。'
      : 'この部品を発注リストへ復元しますか？'
    if (!window.confirm(message)) return
    setError(null)
    setChangingExclusion(true)
    try {
      const res = await fetch('/api/orders/exclusion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, orders: rows.map(({ id, updatedAt }) => ({ id, updatedAt })) }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || '発注リストを更新できませんでした。')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '発注リストを更新できませんでした。')
    } finally {
      setSelected(new Set())
      await fetchOrders()
      setChangingExclusion(false)
    }
  }

  const getSearchWord = (order: OrderRequest) => ({
    jp: order.searchWordJp ?? order.partNameJp,
    en: order.searchWordEn ?? order.partNameEn ?? order.partNameJp,
  })

  return (
    <div className="p-4 sm:p-6">
      <div className="flex flex-wrap justify-between items-center gap-3 mb-4">
        <h1 className="text-xl font-bold">発注管理</h1>
        <span className="text-sm text-gray-600">{loading ? '読み込み中…' : `${orders.length}件`}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 mb-4" aria-label="表示する発注">
        {[false, true].map(showHistory => (
          <button key={String(showHistory)} type="button" disabled={busy} aria-pressed={history === showHistory}
            className="rounded border px-3 py-2 text-sm aria-pressed:bg-slate-800 aria-pressed:text-white disabled:opacity-60"
            onClick={() => {
              if (history === showHistory) return
              setLoading(true)
              setOrders([])
              setSelected(new Set())
              setError(null)
              setHistory(showHistory)
            }}>
            {showHistory ? '除外履歴' : '発注リスト'}
          </button>
        ))}
      </div>
      {error && <div role="alert" className="mb-4 text-sm text-red-700">{error}</div>}

      {!history && pending.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded border p-3 text-sm">
          <label className="flex items-center gap-2">
            <Checkbox disabled={busy}
              checked={checkedRows.length === pending.length ? true : checkedRows.length > 0 ? 'indeterminate' : false}
              onCheckedChange={checked => setSelected(new Set(checked === true ? pending.map(order => order.id) : []))} />
            未発注をすべて選択
          </label>
          <span role="status">{checkedRows.length}件選択中</span>
          <button type="button" disabled={busy || checkedRows.length === 0}
            onClick={() => void changeExclusion('exclude', checkedRows)}
            className="rounded border border-red-300 px-3 py-2 font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
              発注不要
          </button>
        </div>
      )}

      {!loading && orders.length === 0 && !error && (
        <div className="text-center py-16 text-gray-400">
          {history ? '除外履歴はありません' : '表示中の部品はありません'}
        </div>
      )}

      <div className="space-y-3">
        {orders.map(order => {
          const { jp, en } = getSearchWord(order)
          return (
            <div key={order.id} className="border rounded-lg p-4 bg-white shadow-sm">
              <div className="grid gap-4 lg:grid-cols-2">
                {/* 左：部品情報 */}
                <div className="min-w-0 space-y-2 break-words text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    {order.status === 'pending' && (
                      <Checkbox aria-label={`${order.partNameJp}（${order.repair?.inquiryNumber ?? order.id}）を選択`}
                        disabled={busy} checked={selected.has(order.id)}
                        onCheckedChange={checked => setSelected(prev => {
                          const next = new Set(prev)
                          if (checked === true) next.add(order.id)
                          else next.delete(order.id)
                          return next
                        })} />
                    )}
                    <span className={`text-sm px-2 py-0.5 rounded-full font-medium ${STATUS_COLOR[order.status] ?? 'bg-slate-100 text-slate-700'}`}>
                      {STATUS_LABEL[order.status]}
                    </span>
                    <span className="text-base font-semibold">{order.partNameJp}</span>
                    {order.partNameEn && (
                      <span className="text-sm text-gray-400">{order.partNameEn}</span>
                    )}
                    <span className="text-sm text-gray-500">× {order.quantity}</span>
                  </div>
                  <div className="text-sm text-gray-700 flex flex-wrap gap-x-3 gap-y-1">
                    {(order.partRefs || order.partsMaster?.partRefs) && (
                      <span>部品Ref: {order.partRefs || `${order.partsMaster?.partRefs}（部品マスタ）`}</span>
                    )}
                    {order.cousinsNumber && <span>Cousins#: {order.cousinsNumber}</span>}
                    {order.supplier && <span>仕入先: {order.supplier.name}</span>}
                  </div>
                  {order.partType && (
                    <div className="text-gray-700">
                      <span className="font-medium">{order.partType === 'exterior' ? '外装' : '内装'}</span>
                      <dl className="flex flex-wrap gap-x-3 gap-y-1">
                        {order.context.map(({ label, value, fromPartsMaster }) => (
                          <div key={label}>
                            <dt className="inline font-medium">{label}</dt>{' '}
                            <dd className="inline">{value ?? '—'}{fromPartsMaster ? '（部品マスタ）' : ''}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                  {order.repair ? (
                    <div className="flex flex-wrap items-center gap-2 text-blue-700">
                      カルテ: {order.repair.inquiryNumber} / {order.repair.customer.name}
                      <Link href={`/repairs/${order.repair.id}`}
                        className="rounded border border-blue-200 px-3 py-1.5 font-medium hover:bg-blue-50">案件を開く</Link>
                    </div>
                  ) : <div className="text-gray-600">案件未連携</div>}
                  {order.orderedAt && (
                    <div className="text-gray-600">
                      発注日: {new Date(order.orderedAt).toLocaleDateString('ja-JP')}
                    </div>
                  )}
                  {!history && <div className="text-gray-600">
                    入荷予定日: {order.expectedArrivalDate ? order.expectedArrivalDate.slice(0, 10).replace(/-/g, '/') : '未算出'}
                  </div>}
                  {(order.status === 'pending' || order.status === 'ordered') ? (
                    <label className="flex flex-wrap items-center gap-2 text-gray-700">
                      調達配送方法
                      <select
                        aria-label={`${order.partNameJp}の調達配送方法`}
                        className="max-w-full rounded border px-2 py-1 text-sm text-gray-800"
                        value={order.procurementShippingMethodId ?? ''}
                        disabled={busy}
                        onChange={event => updateOrder(order.id, { procurementShippingMethodId: event.target.value ? Number(event.target.value) : null })}
                      >
                        <option value="">未選択</option>
                        {shippingMethods.filter(method => method.isActive || method.id === order.procurementShippingMethodId).map(method => (
                          <option key={method.id} value={method.id}>{method.name}{method.isActive ? '' : '（無効）'}</option>
                        ))}
                        {order.procurementShippingMethod && !shippingMethods.some(method => method.id === order.procurementShippingMethodId) && (
                          <option value={order.procurementShippingMethod.id}>{order.procurementShippingMethod.name}（無効）</option>
                        )}
                      </select>
                    </label>
                  ) : order.procurementShippingMethod && (
                    <div className="text-gray-600">調達配送方法: {order.procurementShippingMethod.name}</div>
                  )}
                  {order.receivedAt && (
                    <div className="text-green-700">
                      入荷日: {new Date(order.receivedAt).toLocaleDateString('ja-JP')}
                    </div>
                  )}
                </div>

                {/* 右：ボタン */}
                <div className="flex flex-col gap-2 items-start lg:items-end">
                  {history && <span className="text-sm text-gray-600">更新日: {new Date(order.updatedAt).toLocaleDateString('ja-JP')}</span>}
                  {order.status === 'excluded' && (
                    <button type="button" disabled={busy} onClick={() => void changeExclusion('restore', [order])}
                      className="rounded border px-3 py-1.5 text-sm font-medium hover:bg-gray-100 disabled:opacity-50">
                      発注リストへ復元
                    </button>
                  )}
                  {!history && (
                    <WorkTimerStartButton input={{ activityType: 'PARTS_ORDER', orderRequestId: order.id, ...(order.repair ? { repairId: order.repair.id } : {}), label: order.partNameJp.slice(0, 200) }}>
                      発注作業開始
                    </WorkTimerStartButton>
                  )}
                  {/* ステータス更新ボタン */}
                  {order.status === 'pending' && (
                    <button
                      type="button"
                      onClick={() => updateStatus(order, 'ordered')}
                      disabled={busy}
                      className="px-4 py-1.5 bg-yellow-500 text-white rounded text-sm font-medium hover:bg-yellow-600 whitespace-nowrap">
                      発注済みにする
                    </button>
                  )}
                  {order.status === 'ordered' && (
                    <button
                      type="button"
                      onClick={() => updateStatus(order, 'received')}
                      disabled={busy}
                      className="px-4 py-1.5 bg-green-600 text-white rounded text-sm font-medium hover:bg-green-700 whitespace-nowrap">
                      入荷済みにする
                    </button>
                  )}
                  {order.status === 'received' && (
                    <button
                      type="button"
                      onClick={() => updateOrder(order.id, { status: 'assigned' })}
                      disabled={busy}
                      className="px-4 py-1.5 bg-white text-green-700 border border-green-300 rounded text-sm font-medium hover:bg-green-50 whitespace-nowrap">
                      案件へ割当
                    </button>
                  )}

                  {/* 検索ボタン */}
                  {!history && <div className="flex flex-wrap gap-1 lg:justify-end">
                    {SEARCH_SITES.map(site => (
                      <a key={site.name}
                        href={site.url(en, jp)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2 py-1 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 whitespace-nowrap">
                        {site.name}
                      </a>
                    ))}
                  </div>}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
