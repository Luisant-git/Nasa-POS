import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';

const PAYMENT_NUMBER_LOCK_ID = 72002002;

@Injectable()
export class SupplierPaymentsService {
  constructor(private prisma: PrismaService) {}

  private normalizeAllocations(rawAllocations: any): Array<{ purchaseId: number | null; amount: number }> {
    if (!rawAllocations || !Array.isArray(rawAllocations)) return [];
    const map = new Map<string, { purchaseId: number | null; amount: number }>();

    for (const a of rawAllocations) {
      const amt = Number(a?.amount) || 0;
      if (amt <= 0) continue;
      const isOB = !a?.purchaseId || a.purchaseId === 'OB';
      const purchaseId = isOB ? null : Number(a.purchaseId);
      if (!isOB && (!Number.isInteger(purchaseId) || (purchaseId as number) <= 0)) {
        throw new BadRequestException('Invalid purchase allocation ID.');
      }
      const key = isOB ? 'OB' : String(purchaseId);
      const prev = map.get(key);
      map.set(key, {
        purchaseId,
        amount: Number(((prev?.amount || 0) + amt).toFixed(2)),
      });
    }

    return Array.from(map.values());
  }

  private async getNextPaymentNoFromTx(tx: Prisma.TransactionClient): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ max_no: number | null }>>`
      SELECT MAX(CAST(SUBSTRING("paymentNo" FROM 5) AS INTEGER)) AS max_no
      FROM "SupplierPayment"
      WHERE "paymentNo" ~ '^PAY-[0-9]+$'
    `;
    const nextNo = (Number(rows?.[0]?.max_no) || 0) + 1;
    return `PAY-${nextNo.toString().padStart(6, '0')}`;
  }

  private async validateAllocations(
    tx: Prisma.TransactionClient,
    supplierId: number,
    allocations: Array<{ purchaseId: number | null; amount: number }>,
    paymentAmount: number,
    excludePaymentId?: number,
  ) {
    const totalAllocated = Number(
      allocations.reduce((sum, a) => sum + a.amount, 0).toFixed(2),
    );
    if (totalAllocated > paymentAmount + 0.009) {
      throw new BadRequestException(
        `Allocations total (RM ${totalAllocated.toFixed(2)}) cannot exceed payment amount (RM ${paymentAmount.toFixed(2)}).`,
      );
    }

    if (allocations.length === 0) return;

    const supplier = await tx.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true, openingBalance: true, openingBalanceType: true },
    });
    if (!supplier) {
      throw new BadRequestException('Supplier not found');
    }

    const purchaseAllocs = allocations.filter((a) => a.purchaseId !== null);
    if (purchaseAllocs.length > 0) {
      const purchaseIds = purchaseAllocs.map((a) => a.purchaseId as number);
      const purchases = await tx.purchase.findMany({
        where: { id: { in: purchaseIds }, supplierId },
        select: { id: true, invoiceNo: true, grandTotal: true },
      });
      const purchaseMap = new Map(purchases.map((p) => [p.id, p]));

      const returnsGrouped = await tx.purchaseReturn.groupBy({
        by: ['purchaseId'],
        where: { purchaseId: { in: purchaseIds } },
        _sum: { totalAmount: true },
      });
      const returnsMap = new Map<number, number>();
      for (const r of returnsGrouped) {
        if (r.purchaseId) returnsMap.set(r.purchaseId, Number(r._sum.totalAmount) || 0);
      }

      const existingAllocsGrouped = await tx.supplierPaymentAllocation.groupBy({
        by: ['purchaseId'],
        where: {
          purchaseId: { in: purchaseIds },
          ...(excludePaymentId ? { supplierPaymentId: { not: excludePaymentId } } : {}),
        },
        _sum: { amount: true },
      });
      const existingAllocMap = new Map<number, number>();
      for (const a of existingAllocsGrouped) {
        if (a.purchaseId) existingAllocMap.set(a.purchaseId, Number(a._sum.amount) || 0);
      }

      for (const alloc of purchaseAllocs) {
        const purchase = purchaseMap.get(alloc.purchaseId as number);
        if (!purchase) {
          throw new BadRequestException(
            `Allocated purchase invoice (ID ${alloc.purchaseId}) was not found for this supplier.`,
          );
        }
        const grandTotal = Number(purchase.grandTotal) || 0;
        const returned = returnsMap.get(purchase.id) || 0;
        const alreadyPaid = existingAllocMap.get(purchase.id) || 0;
        const remaining = Math.max(0, Number((grandTotal - returned - alreadyPaid).toFixed(2)));

        if (alloc.amount > remaining + 0.01) {
          if (remaining < 0.01) {
            throw new BadRequestException(
              `Purchase ${purchase.invoiceNo} is already fully paid (RM 0.00 remaining). Cannot allocate RM ${alloc.amount.toFixed(2)}.`,
            );
          }
          throw new BadRequestException(
            `Purchase ${purchase.invoiceNo} only has RM ${remaining.toFixed(2)} remaining balance. Cannot allocate RM ${alloc.amount.toFixed(2)}.`,
          );
        }
      }
    }

    const obAlloc = allocations.find((a) => a.purchaseId === null);
    if (obAlloc) {
      const openingBalance = supplier.openingBalanceType === 'Cr' ? Number(supplier.openingBalance) || 0 : 0;
      const existingOb = await tx.supplierPaymentAllocation.aggregate({
        where: {
          purchaseId: null,
          supplierPayment: {
            supplierId,
            ...(excludePaymentId ? { id: { not: excludePaymentId } } : {}),
          },
        },
        _sum: { amount: true },
      });
      const alreadyPaidOb = Number(existingOb._sum.amount) || 0;
      const remainingOb = Math.max(0, Number((openingBalance - alreadyPaidOb).toFixed(2)));

      if (obAlloc.amount > remainingOb + 0.01) {
        if (remainingOb < 0.01) {
          throw new BadRequestException(
            `Opening Balance is already fully settled (RM 0.00 remaining). Cannot allocate RM ${obAlloc.amount.toFixed(2)}.`,
          );
        }
        throw new BadRequestException(
          `Opening Balance only has RM ${remainingOb.toFixed(2)} remaining. Cannot allocate RM ${obAlloc.amount.toFixed(2)}.`,
        );
      }
    }
  }

  async create(data: any, userId: number) {
    const supplierId = Number(data.supplierId);
    const amount = Number(data.amount);
    const paymentTypeId = Number(data.paymentTypeId);

    if (!supplierId || !amount || amount <= 0 || !paymentTypeId) {
      throw new BadRequestException('Missing required fields');
    }

    const normalizedAllocations = this.normalizeAllocations(data.allocations);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYMENT_NUMBER_LOCK_ID})`;

        await this.validateAllocations(tx, supplierId, normalizedAllocations, amount);

        const paymentNo = await this.getNextPaymentNoFromTx(tx);

        return tx.supplierPayment.create({
          data: {
            paymentNo,
            date: data.date ? new Date(`${data.date}T00:00:00+08:00`) : new Date(),
            supplierId,
            amount,
            paymentTypeId,
            reference: data.reference,
            remarks: data.remarks,
            userId,
            allocations: normalizedAllocations.length > 0 ? {
              create: normalizedAllocations.map((a) => ({
                purchaseId: a.purchaseId,
                amount: a.amount,
              })),
            } : undefined,
          },
          include: {
            supplier: { select: { id: true, name: true, openingBalance: true, createdAt: true } },
            paymentType: { select: { id: true, name: true } },
            allocations: {
              select: {
                id: true,
                purchaseId: true,
                amount: true,
                purchase: { select: { id: true, invoiceNo: true, date: true, grandTotal: true } },
              },
            },
          },
        });
      });
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      console.error('Error creating supplier payment:', error);
      throw new BadRequestException('Failed to record payment. ' + (error.message || ''));
    }
  }

  async update(id: number, data: any, userId: number) {
    const supplierId = Number(data.supplierId);
    const amount = Number(data.amount);
    const paymentTypeId = Number(data.paymentTypeId);

    if (!supplierId || !amount || amount <= 0 || !paymentTypeId) {
      throw new BadRequestException('Missing required fields');
    }

    const normalizedAllocations = this.normalizeAllocations(data.allocations);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYMENT_NUMBER_LOCK_ID})`;

        const existing = await tx.supplierPayment.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!existing) {
          throw new NotFoundException(`Payment (ID ${id}) not found.`);
        }

        await this.validateAllocations(tx, supplierId, normalizedAllocations, amount, id);

        return tx.supplierPayment.update({
          where: { id },
          data: {
            date: data.date ? new Date(`${data.date}T00:00:00+08:00`) : new Date(),
            supplierId,
            amount,
            paymentTypeId,
            reference: data.reference,
            remarks: data.remarks,
            userId,
            allocations: data.allocations && Array.isArray(data.allocations) ? {
              deleteMany: {},
              create: normalizedAllocations.map((a) => ({
                purchaseId: a.purchaseId,
                amount: a.amount,
              })),
            } : undefined,
          },
          include: {
            supplier: { select: { id: true, name: true, openingBalance: true, createdAt: true } },
            paymentType: { select: { id: true, name: true } },
            allocations: {
              select: {
                id: true,
                purchaseId: true,
                amount: true,
                purchase: { select: { id: true, invoiceNo: true, date: true, grandTotal: true } },
              },
            },
          },
        });
      });
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      console.error('Error updating supplier payment:', error);
      throw new BadRequestException('Failed to update payment. ' + (error.message || ''));
    }
  }

  async remove(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('Invalid payment ID.');
    }

    const existing = await this.prisma.supplierPayment.findUnique({
      where: { id },
      select: { id: true, paymentNo: true },
    });
    if (!existing) {
      throw new NotFoundException(`Payment (ID ${id}) not found.`);
    }

    await this.prisma.supplierPayment.delete({ where: { id } });
    return { deleted: true, id: existing.id, paymentNo: existing.paymentNo };
  }

  async findAll() {
    const [payments, returnsByPurchase] = await Promise.all([
      this.prisma.supplierPayment.findMany({
        orderBy: [
          { date: 'desc' },
          { id: 'desc' },
        ],
        select: {
          id: true,
          paymentNo: true,
          date: true,
          supplierId: true,
          amount: true,
          paymentTypeId: true,
          reference: true,
          remarks: true,
          supplier: {
            select: {
              id: true,
              name: true,
              openingBalance: true,
              createdAt: true,
            },
          },
          paymentType: {
            select: {
              id: true,
              name: true,
            },
          },
          paymentMode: {
            select: {
              id: true,
              name: true,
            },
          },
          allocations: {
            orderBy: { id: 'asc' },
            select: {
              id: true,
              purchaseId: true,
              amount: true,
              purchase: {
                select: {
                  id: true,
                  invoiceNo: true,
                  date: true,
                  grandTotal: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.purchaseReturn.groupBy({
        by: ['purchaseId'],
        where: { purchaseId: { not: null } },
        _sum: { totalAmount: true },
      }),
    ]);

    const returnsMap = new Map<number, number>();
    for (const r of returnsByPurchase) {
      if (r.purchaseId) returnsMap.set(r.purchaseId, Number(r._sum.totalAmount) || 0);
    }

    const chronological = [...payments].sort((a, b) => {
      const timeDiff = new Date(a.date).getTime() - new Date(b.date).getTime();
      return timeDiff !== 0 ? timeDiff : a.id - b.id;
    });

    const cumulativeByPurchase = new Map<number, number>();
    const cumulativeByOB = new Map<number, number>();
    const allocMeta = new Map<number, { cumulativePaid: number; outstandingAfter: number }>();

    for (const p of chronological) {
      for (const a of p.allocations || []) {
        const amt = Number(a.amount) || 0;
        if (a.purchaseId) {
          const prev = cumulativeByPurchase.get(a.purchaseId) || 0;
          const next = Number((prev + amt).toFixed(2));
          cumulativeByPurchase.set(a.purchaseId, next);

          const origAmt = Number(a.purchase?.grandTotal || 0);
          const retAmt = returnsMap.get(a.purchaseId) || 0;
          const outstandingAfter = Math.max(0, Number((origAmt - retAmt - next).toFixed(2)));
          allocMeta.set(a.id, { cumulativePaid: next, outstandingAfter });
        } else {
          const prev = cumulativeByOB.get(p.supplierId) || 0;
          const next = Number((prev + amt).toFixed(2));
          cumulativeByOB.set(p.supplierId, next);

          const origAmt = Number(p.supplier?.openingBalance || amt);
          const outstandingAfter = Math.max(0, Number((origAmt - next).toFixed(2)));
          allocMeta.set(a.id, { cumulativePaid: next, outstandingAfter });
        }
      }
    }

    return payments.map((p) => ({
      ...p,
      allocations: (p.allocations || []).map((a) => {
        const meta = allocMeta.get(a.id);
        return {
          ...a,
          cumulativePaid: meta?.cumulativePaid ?? (Number(a.amount) || 0),
          outstandingAfter: meta?.outstandingAfter ?? 0,
        };
      }),
    }));
  }

  async getBalance(supplierId: number, excludePaymentId?: number) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
    });

    if (!supplier) {
      throw new BadRequestException('Supplier not found');
    }

    const creditMode = await this.prisma.paymentMode.findFirst({
      where: { name: { equals: 'Credit', mode: 'insensitive' } },
    });
    const creditModeId = creditMode?.id || -1;

    const [purchases, payments, purchaseReturns] = await Promise.all([
      this.prisma.purchase.aggregate({
        where: {
          supplierId,
          paymentModeId: creditModeId,
        },
        _sum: { grandTotal: true },
      }),
      this.prisma.supplierPayment.aggregate({
        where: {
          supplierId,
          ...(excludePaymentId ? { id: { not: excludePaymentId } } : {}),
        },
        _sum: { amount: true },
      }),
      this.prisma.purchaseReturn.aggregate({
        where: { supplierId },
        _sum: { totalAmount: true },
      }),
    ]);

    const openingBalance = Number(supplier.openingBalance) || 0;
    const isOpeningCredit = supplier.openingBalanceType === 'Cr';
    const isOpeningDebit = supplier.openingBalanceType === 'Dr';

    let totalOwed = 0;
    if (isOpeningCredit) totalOwed += openingBalance;
    if (isOpeningDebit) totalOwed -= openingBalance;

    const totalPurchases = Number(purchases._sum.grandTotal) || 0;
    const totalPaid = Number(payments._sum.amount) || 0;
    const totalReturns = Number(purchaseReturns._sum.totalAmount) || 0;

    const balance = Number((totalOwed + totalPurchases - totalPaid - totalReturns).toFixed(2));

    return { balance, totalReturns };
  }

  async generatePaymentNo() {
    return this.prisma.$transaction(async (tx) => this.getNextPaymentNoFromTx(tx));
  }

  async getUnpaidBills(supplierId: number, excludePaymentId?: number) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
    });

    if (!supplier) {
      throw new BadRequestException('Supplier not found');
    }

    const [allPayments, purchaseReturns, creditMode, excludedAllocRows] = await Promise.all([
      this.prisma.supplierPayment.findMany({
        where: { supplierId },
        include: { allocations: true },
      }),
      this.prisma.purchaseReturn.findMany({
        where: { supplierId },
      }),
      this.prisma.paymentMode.findFirst({
        where: { name: { equals: 'Credit', mode: 'insensitive' } },
      }),
      excludePaymentId
        ? this.prisma.supplierPaymentAllocation.findMany({
            where: { supplierPaymentId: excludePaymentId },
          })
        : Promise.resolve([] as Array<{ purchaseId: number | null; amount: Prisma.Decimal }>),
    ]);

    const excludedAllocations: Record<string | number, number> = {};
    excludedAllocRows.forEach((a) => {
      if (a.purchaseId) {
        excludedAllocations[a.purchaseId] = Number(a.amount);
      } else {
        excludedAllocations['OB'] = Number(a.amount);
      }
    });

    const openingBalance = Number(supplier.openingBalance) || 0;
    const isOpeningCredit = supplier.openingBalanceType === 'Cr';
    const isOpeningDebit = supplier.openingBalanceType === 'Dr';

    let totalOldUnallocatedPaid = 0;
    const mappedAllocations: Record<string | number, number> = {};

    for (const p of allPayments) {
      if (excludePaymentId && p.id === excludePaymentId) continue;
      const paymentAmount = Number(p.amount) || 0;
      if (!p.allocations || p.allocations.length === 0) {
        totalOldUnallocatedPaid += paymentAmount;
      } else {
        const rawAllocSum = p.allocations.reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
        const factor = rawAllocSum > paymentAmount && rawAllocSum > 0 ? paymentAmount / rawAllocSum : 1;
        let effectiveAllocSum = 0;

        for (const a of p.allocations) {
          const amt = (Number(a.amount) || 0) * factor;
          effectiveAllocSum += amt;

          if (a.purchaseId) {
            mappedAllocations[a.purchaseId] = (mappedAllocations[a.purchaseId] || 0) + amt;
          } else {
            if (isOpeningCredit && openingBalance > 0) {
              mappedAllocations['OB'] = (mappedAllocations['OB'] || 0) + amt;
            } else {
              totalOldUnallocatedPaid += amt;
            }
          }
        }

        const unallocated = paymentAmount - effectiveAllocSum;
        if (unallocated > 0.009) {
          totalOldUnallocatedPaid += unallocated;
        }
      }
    }

    const mappedReturns: Record<number, number> = {};
    let unmappedReturns = 0;

    purchaseReturns.forEach((pr) => {
      const amt = Number(pr.totalAmount) || 0;
      if (pr.purchaseId) {
        mappedReturns[pr.purchaseId] = (mappedReturns[pr.purchaseId] || 0) + amt;
      } else {
        unmappedReturns += amt;
      }
    });

    totalOldUnallocatedPaid += unmappedReturns;

    const bills: any[] = [];

    if (isOpeningCredit && openingBalance > 0) {
      const obAllocated = mappedAllocations['OB'] || 0;
      bills.push({
        id: 'OB',
        entryNo: 'Opening Balance',
        date: supplier.createdAt,
        total: openingBalance,
        returned: 0,
        allocated: obAllocated,
        received: obAllocated,
        pending: Math.max(0, Number((openingBalance - obAllocated).toFixed(2))),
        isOpeningBalance: true,
      });
    } else if (isOpeningDebit && openingBalance > 0) {
      totalOldUnallocatedPaid += openingBalance;
    }

    const creditModeId = creditMode?.id || -1;

    const purchases = await this.prisma.purchase.findMany({
      where: {
        supplierId,
        paymentModeId: creditModeId,
      },
      orderBy: { date: 'asc' },
    });

    for (const purchase of purchases) {
      const billTotal = Number(purchase.grandTotal) || 0;
      const returnedAmt = mappedReturns[purchase.id] || 0;
      const allocatedAmt = mappedAllocations[purchase.id] || 0;
      const netPendingRaw = Number((billTotal - returnedAmt - allocatedAmt).toFixed(2));
      let initialPending = 0;
      if (netPendingRaw < 0) {
        totalOldUnallocatedPaid += Math.abs(netPendingRaw);
      } else {
        initialPending = netPendingRaw;
      }

      bills.push({
        id: purchase.id,
        entryNo: purchase.invoiceNo,
        date: purchase.date,
        total: billTotal,
        returned: returnedAmt,
        allocated: allocatedAmt,
        received: allocatedAmt,
        pending: initialPending,
        isOpeningBalance: false,
      });
    }

    for (const bill of bills) {
      const remainingPending = bill.pending;
      bill.received = bill.allocated;

      if (remainingPending <= 0.009) {
        bill.pending = 0;
        continue;
      }

      if (excludedAllocations[bill.id] !== undefined) {
        continue;
      }

      const currentTotalPaid = Number(totalOldUnallocatedPaid.toFixed(2));

      if (currentTotalPaid >= remainingPending) {
        bill.received = Number((bill.received + remainingPending).toFixed(2));
        bill.pending = 0;
        totalOldUnallocatedPaid = Number((totalOldUnallocatedPaid - remainingPending).toFixed(2));
      } else if (currentTotalPaid > 0 && currentTotalPaid < remainingPending) {
        bill.received = Number((bill.received + currentTotalPaid).toFixed(2));
        bill.pending = Number((remainingPending - currentTotalPaid).toFixed(2));
        totalOldUnallocatedPaid = 0;
      }
    }

    return bills;
  }

  async getConsolidationReport(startDate?: string, endDate?: string) {
    const start = startDate ? new Date(`${startDate}T00:00:00+08:00`) : null;
    const end = endDate ? new Date(`${endDate}T23:59:59.999+08:00`) : null;
    const dateFilter: any = {};
    if (start) dateFilter.gte = start;
    if (end) dateFilter.lte = end;
    const hasDateFilter = Boolean(start || end);

    const [suppliers, creditMode] = await Promise.all([
      this.prisma.supplier.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.paymentMode.findFirst({
        where: { name: { equals: 'Credit', mode: 'insensitive' } },
      }),
    ]);
    const creditModeId = creditMode?.id || -1;

    const [
      prePurchasesGrouped,
      prePaymentsGrouped,
      preReturnsGrouped,
      purchasesGrouped,
      paymentsGrouped,
      returnsGrouped,
    ] = await Promise.all([
      start
        ? this.prisma.purchase.groupBy({
            by: ['supplierId'],
            where: { paymentModeId: creditModeId, date: { lt: start } },
            _sum: { grandTotal: true },
          })
        : Promise.resolve([] as any[]),
      start
        ? this.prisma.supplierPayment.groupBy({
            by: ['supplierId'],
            where: { date: { lt: start } },
            _sum: { amount: true },
          })
        : Promise.resolve([] as any[]),
      start
        ? this.prisma.purchaseReturn.groupBy({
            by: ['supplierId'],
            where: { date: { lt: start } },
            _sum: { totalAmount: true },
          })
        : Promise.resolve([] as any[]),
      this.prisma.purchase.groupBy({
        by: ['supplierId'],
        where: {
          paymentModeId: creditModeId,
          ...(hasDateFilter ? { date: dateFilter } : {}),
        },
        _sum: { grandTotal: true },
      }),
      this.prisma.supplierPayment.groupBy({
        by: ['supplierId'],
        where: hasDateFilter ? { date: dateFilter } : undefined,
        _sum: { amount: true },
      }),
      this.prisma.purchaseReturn.groupBy({
        by: ['supplierId'],
        where: hasDateFilter ? { date: dateFilter } : undefined,
        _sum: { totalAmount: true },
      }),
    ]);

    const toMap = (rows: any[], field: string) => {
      const m = new Map<number, number>();
      for (const r of rows) {
        m.set(r.supplierId, Number(r._sum?.[field]) || 0);
      }
      return m;
    };

    const prePurchasesMap = toMap(prePurchasesGrouped, 'grandTotal');
    const prePaymentsMap = toMap(prePaymentsGrouped, 'amount');
    const preReturnsMap = toMap(preReturnsGrouped, 'totalAmount');
    const purchasesMap = toMap(purchasesGrouped, 'grandTotal');
    const paymentsMap = toMap(paymentsGrouped, 'amount');
    const returnsMap = toMap(returnsGrouped, 'totalAmount');

    return suppliers.map((s) => {
      let forwardingBalance = 0;
      const openingBal = Number(s.openingBalance) || 0;
      if (s.openingBalanceType === 'Cr') forwardingBalance += openingBal;
      if (s.openingBalanceType === 'Dr') forwardingBalance -= openingBal;

      if (start) {
        forwardingBalance += prePurchasesMap.get(s.id) || 0;
        forwardingBalance -= prePaymentsMap.get(s.id) || 0;
        forwardingBalance -= preReturnsMap.get(s.id) || 0;
      }

      const displayOpeningBalance = Math.abs(forwardingBalance);
      const displayOpeningBalanceType = forwardingBalance >= 0 ? 'Cr' : 'Dr';

      const totalPurchases = purchasesMap.get(s.id) || 0;
      const totalPayments = paymentsMap.get(s.id) || 0;
      const totalReturns = returnsMap.get(s.id) || 0;
      const netPending = forwardingBalance + totalPurchases - totalPayments - totalReturns;

      return {
        supplierId: s.id,
        supplierName: s.name,
        phone: s.phone || '-',
        openingBalance: Number(displayOpeningBalance.toFixed(2)),
        openingBalanceType: displayOpeningBalanceType,
        totalPurchases: Number(totalPurchases.toFixed(2)),
        totalPayments: Number(totalPayments.toFixed(2)),
        totalReturns: Number(totalReturns.toFixed(2)),
        netPending: Number(netPending.toFixed(2)),
      };
    });
  }
}
