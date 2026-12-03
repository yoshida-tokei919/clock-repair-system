
import React from 'react';
import { Page, Text, View, Document, StyleSheet, Font } from '@react-pdf/renderer';
import { formatPartDisplay } from '@/lib/formatPartDisplay';
import { formatWatchInformation } from '@/lib/timepiece-type';
import type { TimepieceType } from '@prisma/client';
import { formatDocumentHonorific } from './document-honorific';

Font.register({
    family: 'Noto Sans JP',
    src: '/fonts/NotoSansJP-Regular.otf',
});

const styles = StyleSheet.create({
    page: { padding: 30, fontFamily: 'Noto Sans JP', fontSize: 10, color: '#333' },
    header: { marginBottom: 20, borderBottomWidth: 1, borderColor: '#333', paddingBottom: 5, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end' },
    title: { fontSize: 18, fontWeight: 'bold' },
    date: { fontSize: 10 },
    infoArea: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 20 },
    recipient: { fontSize: 12, borderBottomWidth: 1, borderColor: '#ccc', paddingBottom: 2 },
    sender: { fontSize: 9, textAlign: 'right', lineHeight: 1.3 },

    b2bContainer: { marginTop: 10, borderTopWidth: 2, borderColor: '#333' },
    b2bRow: { borderBottomWidth: 1, borderColor: '#ccc', paddingVertical: 4 },

    colNo: { fontSize: 9, fontWeight: 'bold' },
    colInquiry: { fontSize: 9 },
    colEndUser: { fontSize: 9 },
    colWatch: { fontSize: 9, fontWeight: 'bold' },
    colTotal: { fontSize: 10, textAlign: 'right', fontWeight: 'bold' },

    summaryArea: { marginTop: 20, alignItems: 'flex-end' },
    summaryRow: { flexDirection: 'row', justifyContent: 'flex-end', width: '50%', marginBottom: 3 },
    summaryLabel: { width: '40%', textAlign: 'right', marginRight: 10, fontSize: 9 },
    summaryValue: { width: '30%', textAlign: 'right', fontSize: 10 },
    grandTotal: { borderTopWidth: 2, borderColor: '#333', paddingTop: 4, fontWeight: 'bold' }
});

// --- V2 DELIVERY DOCUMENT ---
// Rules: B2B List Format, Grand Total Required, Serial/Ref Required, Shipping Fee Required.

export interface DeliveryDocumentProps {
    data: {
        deliveryNumber: string;
        date: string;
        customer: { name: string; type: 'business' | 'individual'; address?: string; };
        jobs: {
            inquiryNumber: string;
            endUserName?: string;
            partnerRef?: string;
            watch: { brand: string; model: string; ref?: string; caseRef?: string; serial?: string; timepieceType?: TimepieceType | null; timepieceTypeLabel?: string | null; };
            items: { name: string; price: number; quantity?: number; type?: string; grade?: string; note2?: string; displayName?: string; }[];
        }[];
        goodsItems?: { name: string; quantity: number; unit: string; unitPrice: number }[];
        goodsSubtotalAmount?: number;
        taxRate: number; // 0.1
        pricingTaxMode?: string;
        subtotalAmount?: number;
        taxAmount?: number;
        shippingFee: number; // Added
        historicalRefunds?: { inquiryNumber: string; originalSaleReference: string; amount: number; method: 'OFFSET' | 'BANK'; status: string; taxStatus: string; reason: string }[];
    }
}

export function DeliveryDocument({ data }: DeliveryDocumentProps) {
    const isB2C = data.customer.type === 'individual';
    // Calc Totals
    const inclusive = data.pricingTaxMode === "INCLUSIVE";
    const subTotal = data.subtotalAmount ?? data.jobs.reduce((sum, job) => sum + job.items.reduce((s, i) => s + i.price * (i.quantity ?? 1), 0), 0);
    const tax = data.taxAmount ?? Math.floor(subTotal * data.taxRate);
    const grandTotal = subTotal + tax + (data.shippingFee || 0);
    const activeRefunds = (data.historicalRefunds ?? []).filter(refund => refund.status !== 'CANCELLED');
    const refundTotal = activeRefunds.reduce((sum, refund) => sum + refund.amount, 0);

    return (
        <Document>
            <Page size="A4" style={styles.page}>
                {/* HEAD */}
                <View style={styles.header}>
                    <Text style={styles.title}>納 品 書</Text>
                    <View style={{ alignItems: 'flex-end' }}>
                        <Text style={styles.date}>発行日: {data.date}</Text>
                        <Text style={{ fontSize: 10, marginTop: 2 }}>No. {data.deliveryNumber}</Text>
                    </View>
                </View>

                {/* INFO */}
                <View style={styles.infoArea}>
                    <View style={{ width: '55%' }}>
                        <Text style={styles.recipient}>{formatDocumentHonorific(data.customer.name, isB2C ? '様' : '御中')}</Text>
                        <Text style={{ fontSize: 9, color: '#555', marginTop: 4 }}>{data.customer.address || ""}</Text>
                        <Text style={{ fontSize: 9, marginTop: 10 }}>下記の通り納品申し上げます。</Text>
                    </View>
                    <View style={{ width: '40%' }}>
                        <Text style={styles.sender}>ヨシダ時計修理工房</Text>
                        <Text style={styles.sender}>〒651-1213 神戸市北区広陵町1-162-1-401</Text>
                        {!isB2C && <Text style={styles.sender}>TEL: 090-2041-8275</Text>}
                    </View>
                </View>

                {/* LIST TABLE */}
                <View style={styles.b2bContainer}>
                    <View style={{ flexDirection: 'row', borderBottomWidth: 1, borderColor: '#000', paddingBottom: 4, marginBottom: 4 }}>
                        <Text style={[styles.colNo, { width: '5%' }]}>No.</Text>
                        <Text style={[styles.colInquiry, { width: '10%' }]}>管理No</Text>
                        <Text style={[styles.colInquiry, { width: '10%' }]}>貴社管理No</Text>
                        <Text style={[styles.colEndUser, { width: '15%' }]}>お客様名</Text>
                        <Text style={[styles.colWatch, { width: '35%' }]}>時計情報 / 単価</Text>
                        <Text style={[styles.colTotal, { width: '15%' }]}>{inclusive ? '金額(税込)' : '小計(税抜)'}</Text>
                    </View>

                    {data.jobs.map((job, idx) => {
                        const jobTotal = job.items.reduce((s, i) => s + i.price * (i.quantity ?? 1), 0);
                        // FIXED: Added Ref to watch info
                        const watchInfo = formatWatchInformation(job.watch, 'delivery');

                        return (
                            <View key={idx} style={styles.b2bRow}>
                                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                    <Text style={[styles.colNo, { width: '5%' }]}>{idx + 1}</Text>
                                    <Text style={[styles.colInquiry, { width: '10%' }]}>{job.inquiryNumber}</Text>
                                    <Text style={[styles.colInquiry, { width: '10%', fontSize: 8 }]}>{job.partnerRef || '-'}</Text>
                                    <Text style={[styles.colEndUser, { width: '15%' }]}>{formatDocumentHonorific(job.endUserName, '様', '-')}</Text>

                                    <View style={{ width: '35%' }}>
                                        <Text style={{ fontSize: 9, fontWeight: 'bold', marginBottom: 2 }}>{watchInfo}</Text>
                                        <View style={{ borderLeftWidth: 1, borderColor: '#eee', paddingLeft: 4 }}>
                                            {job.items.map((item, i) => (
                                                <View key={i} style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 1 }}>
                                                    <Text style={{ fontSize: 7, color: '#555', width: '75%' }}>- {item.displayName || (item.type === 'part' ? formatPartDisplay({ name: item.name, grade: item.grade, note2: item.note2 }) : item.name)}</Text>
                                                    <Text style={{ fontSize: 7, color: '#333', width: '25%', textAlign: 'right' }}>¥{item.price.toLocaleString()}</Text>
                                                </View>
                                            ))}
                                        </View>
                                    </View>

                                    <Text style={[styles.colTotal, { width: '15%' }]}>¥{jobTotal.toLocaleString()}</Text>
                                </View>
                            </View>
                        );
                    })}
                </View>

                {!!data.goodsItems?.length && <View style={{ marginTop: 12, borderTopWidth: 1, borderColor: '#333' }}>
                    <Text style={{ fontSize: 11, fontWeight: 'bold', marginVertical: 5 }}>物品納品</Text>
                    {data.goodsItems.map((item, index) => <View key={index} style={{ flexDirection: 'row', borderBottomWidth: 1, borderColor: '#ddd', paddingVertical: 3 }}>
                        <Text style={{ width: '48%' }}>{item.name}</Text><Text style={{ width: '17%', textAlign: 'right' }}>{item.quantity} {item.unit}</Text>
                        <Text style={{ width: '17%', textAlign: 'right' }}>¥{item.unitPrice.toLocaleString()}</Text>
                        <Text style={{ width: '18%', textAlign: 'right' }}>¥{(item.quantity * item.unitPrice).toLocaleString()}</Text>
                    </View>)}
                    <Text style={{ textAlign: 'right', marginTop: 4 }}>物品 税抜小計 ¥{(data.goodsSubtotalAmount ?? 0).toLocaleString()}</Text>
                </View>}

                {/* TOTALS */}
                <View style={styles.summaryArea}>
                    <View style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>{inclusive ? '課税対象額（税込）' : '小計'}</Text>
                        <Text style={styles.summaryValue}>¥{(inclusive ? subTotal + tax : subTotal).toLocaleString()}</Text>
                    </View>
                    <View style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>{inclusive ? '内消費税 (10%)' : '消費税 (10%)'}</Text>
                        <Text style={styles.summaryValue}>¥{tax.toLocaleString()}</Text>
                    </View>
                    <View style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>{inclusive || data.goodsItems?.length ? '送料（税込）' : '送料'}</Text>
                        <Text style={styles.summaryValue}>¥{(data.shippingFee || 0).toLocaleString()}</Text>
                    </View>
                    <View style={[styles.summaryRow, styles.grandTotal]}>
                        <Text style={[styles.summaryLabel, { fontWeight: 'bold' }]}>{activeRefunds.length ? '今回納品額' : '合計金額'}</Text>
                        <Text style={[styles.summaryValue, { fontWeight: 'bold', fontSize: 12 }]}>¥{grandTotal.toLocaleString()}</Text>
                    </View>
                    {activeRefunds.map((refund, index) => <View key={index} style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>過去修理返金予定（{refund.inquiryNumber} / {refund.originalSaleReference}）</Text>
                        <Text style={styles.summaryValue}>-¥{refund.amount.toLocaleString()}</Text>
                    </View>)}
                    {activeRefunds.length > 0 && <>
                        <View style={[styles.summaryRow, styles.grandTotal]}>
                            <Text style={styles.summaryLabel}>差引表示額</Text>
                            <Text style={styles.summaryValue}>{grandTotal - refundTotal < 0 ? '-¥' : '¥'}{Math.abs(grandTotal - refundTotal).toLocaleString()}</Text>
                        </View>
                        <Text style={{ fontSize: 8, marginTop: 4 }}>返金予定の記録です。返金・請求相殺の完了を示すものではありません。</Text>
                        <Text style={{ fontSize: 8 }}>{[...new Set(activeRefunds.map(refund => refund.method === 'OFFSET' ? '請求相殺予定' : '銀行返金予定'))].join(' / ')} / {activeRefunds.some(refund => refund.taxStatus === 'PENDING') ? '税務確認待ち' : '税務確認済み'}・適格返還請求書ではありません</Text>
                    </>}
                </View>
            </Page>
        </Document>
    );
}
