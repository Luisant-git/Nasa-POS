import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';

const RECEIPT_NUMBER_LOCK_ID = 72002001;

@Injectable()
export class CustomerReceiptsService {
  constructor(private prisma: PrismaService) {}

  private normalizeAllocations(rawAllocations: any): Array<{ saleId: number | null; amount: number }> {
    if (!rawAllocations || !Array.isArray(rawAllocations)) return [];
    const map = new Map<string, { saleId: number | null; amount: number }>();

    for (const a of rawAllocations) {
      const amt = Number(a?.amount) || 0;
      if (amt <= 0) continue;
      const isOB = !a?.saleId || a.saleId === 'OB';
      const saleId = isOB ? null : Number(a.saleId);
      if (!isOB && (!Number.isInteger(saleId) || (saleId as number) <= 0)) {
        throw new BadRequestException('Invalid invoice allocation ID.');
      }
      const key = isOB ? 'OB' : String(saleId);
      const prev = map.get(key);
      map.set(key, {
        saleId,
        amount: Number(((prev?.amount || 0) + amt).toFixed(2)),
      });
    }

    return Array.from(map.values());
  }

  private async getNextReceiptNoFromTx(tx: Prisma.TransactionClient): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ max_no: number | null }>>`
      SELECT MAX(CAST(SUBSTRING("receiptNo" FROM 5) AS INTEGER)) AS max_no
      FROM "CustomerReceipt"
      WHERE "receiptNo" ~ '^REC-[0-9]+$'
    `;
    const nextNo = (Number(rows?.[0]?.max_no) || 0) + 1;
    return `REC-${nextNo.toString().padStart(6, '0')}`;
  }

  private async validateAllocations(
    tx: Prisma.TransactionClient,
    customerId: number,
    allocations: Array<{ saleId: number | null; amount: number }>,
    receiptAmount: number,
    excludeReceiptId?: number,
  ) {
    const totalAllocated = Number(
      allocations.reduce((sum, a) => sum + a.amount, 0).toFixed(2),
    );
    if (totalAllocated > receiptAmount + 0.009) {
      throw new BadRequestException(
        `Allocations total (RM ${totalAllocated.toFixed(2)}) cannot exceed receipt amount (RM ${receiptAmount.toFixed(2)}).`,
      );
    }

    if (allocations.length === 0) return;

    const customer = await tx.customer.findUnique({
      where: { id: customerId },
      select: { id: true, name: true, openingBalance: true, openingBalanceType: true },
    });
    if (!customer) {
      throw new BadRequestException('Customer not found');
    }

    const saleAllocs = allocations.filter((a) => a.saleId !== null);
    if (saleAllocs.length > 0) {
      const saleIds = saleAllocs.map((a) => a.saleId as number);
      const sales = await tx.sale.findMany({
        where: { id: { in: saleIds }, customerId },
        select: { id: true, invoiceNo: true, grandTotal: true },
      });
      const saleMap = new Map(sales.map((s) => [s.id, s]));

      const returnsGrouped = await tx.salesReturn.groupBy({
        by: ['saleId'],
        where: { saleId: { in: saleIds } },
        _sum: { totalAmount: true },
      });
      const returnsMap = new Map<number, number>();
      for (const r of returnsGrouped) {
        if (r.saleId) returnsMap.set(r.saleId, Number(r._sum.totalAmount) || 0);
      }

      const existingAllocsGrouped = await tx.customerReceiptAllocation.groupBy({
        by: ['saleId'],
        where: {
          saleId: { in: saleIds },
          ...(excludeReceiptId ? { customerReceiptId: { not: excludeReceiptId } } : {}),
        },
        _sum: { amount: true },
      });
      const existingAllocMap = new Map<number, number>();
      for (const a of existingAllocsGrouped) {
        if (a.saleId) existingAllocMap.set(a.saleId, Number(a._sum.amount) || 0);
      }

      for (const alloc of saleAllocs) {
        const sale = saleMap.get(alloc.saleId as number);
        if (!sale) {
          throw new BadRequestException(
            `Allocated invoice (ID ${alloc.saleId}) was not found for this customer.`,
          );
        }
        const grandTotal = Number(sale.grandTotal) || 0;
        const returned = returnsMap.get(sale.id) || 0;
        const alreadyPaid = existingAllocMap.get(sale.id) || 0;
        const remaining = Math.max(0, Number((grandTotal - returned - alreadyPaid).toFixed(2)));

        if (alloc.amount > remaining + 0.01) {
          if (remaining < 0.01) {
            throw new BadRequestException(
              `Invoice ${sale.invoiceNo} is already fully paid (RM 0.00 remaining). Cannot allocate RM ${alloc.amount.toFixed(2)}.`,
            );
          }
          throw new BadRequestException(
            `Invoice ${sale.invoiceNo} only has RM ${remaining.toFixed(2)} remaining balance. Cannot allocate RM ${alloc.amount.toFixed(2)}.`,
          );
        }
      }
    }

    const obAlloc = allocations.find((a) => a.saleId === null);
    if (obAlloc) {
      const openingBalance = customer.openingBalanceType === 'Dr' ? Number(customer.openingBalance) || 0 : 0;
      const existingOb = await tx.customerReceiptAllocation.aggregate({
        where: {
          saleId: null,
          customerReceipt: {
            customerId,
            ...(excludeReceiptId ? { id: { not: excludeReceiptId } } : {}),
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
    const customerId = Number(data.customerId);
    const amount = Number(data.amount);
    const paymentTypeId = Number(data.paymentTypeId);

    if (!customerId || !amount || amount <= 0 || !paymentTypeId) {
      throw new BadRequestException('Missing required fields');
    }

    const normalizedAllocations = this.normalizeAllocations(data.allocations);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RECEIPT_NUMBER_LOCK_ID})`;

        await this.validateAllocations(tx, customerId, normalizedAllocations, amount);

        const receiptNo = await this.getNextReceiptNoFromTx(tx);

        return tx.customerReceipt.create({
          data: {
            receiptNo,
            date: data.date ? new Date(`${data.date}T00:00:00+08:00`) : new Date(),
            customerId,
            amount,
            paymentTypeId,
            reference: data.reference,
            remarks: data.remarks,
            userId,
            allocations: normalizedAllocations.length > 0 ? {
              create: normalizedAllocations.map((a) => ({
                saleId: a.saleId,
                amount: a.amount,
              })),
            } : undefined,
          },
          include: {
            customer: { select: { id: true, name: true, openingBalance: true, createdAt: true } },
            paymentType: { select: { id: true, name: true } },
            allocations: {
              select: {
                id: true,
                saleId: true,
                amount: true,
                sale: { select: { id: true, invoiceNo: true, date: true, grandTotal: true } },
              },
            },
          },
        });
      });
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      console.error('Error creating customer receipt:', error);
      throw new BadRequestException('Failed to record receipt. ' + (error.message || ''));
    }
  }

  async update(id: number, data: any, userId: number) {
    const customerId = Number(data.customerId);
    const amount = Number(data.amount);
    const paymentTypeId = Number(data.paymentTypeId);

    if (!customerId || !amount || amount <= 0 || !paymentTypeId) {
      throw new BadRequestException('Missing required fields');
    }

    const normalizedAllocations = this.normalizeAllocations(data.allocations);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RECEIPT_NUMBER_LOCK_ID})`;

        const existing = await tx.customerReceipt.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!existing) {
          throw new NotFoundException(`Receipt (ID ${id}) not found.`);
        }

        await this.validateAllocations(tx, customerId, normalizedAllocations, amount, id);

        return tx.customerReceipt.update({
          where: { id },
          data: {
            date: data.date ? new Date(`${data.date}T00:00:00+08:00`) : new Date(),
            customerId,
            amount,
            paymentTypeId,
            reference: data.reference,
            remarks: data.remarks,
            userId,
            allocations: data.allocations && Array.isArray(data.allocations) ? {
              deleteMany: {},
              create: normalizedAllocations.map((a) => ({
                saleId: a.saleId,
                amount: a.amount,
              })),
            } : undefined,
          },
          include: {
            customer: { select: { id: true, name: true, openingBalance: true, createdAt: true } },
            paymentType: { select: { id: true, name: true } },
            allocations: {
              select: {
                id: true,
                saleId: true,
                amount: true,
                sale: { select: { id: true, invoiceNo: true, date: true, grandTotal: true } },
              },
            },
          },
        });
      });
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      console.error('Error updating customer receipt:', error);
      throw new BadRequestException('Failed to update receipt. ' + (error.message || ''));
    }
  }

  async remove(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('Invalid receipt ID.');
    }

    const existing = await this.prisma.customerReceipt.findUnique({
      where: { id },
      select: { id: true, receiptNo: true },
    });
    if (!existing) {
      throw new NotFoundException(`Receipt (ID ${id}) not found.`);
    }

    await this.prisma.customerReceipt.delete({ where: { id } });
    return { deleted: true, id: existing.id, receiptNo: existing.receiptNo };
  }

  async findAll() {
    const [receipts, returnsBySale] = await Promise.all([
      this.prisma.customerReceipt.findMany({
        orderBy: [
          { date: 'desc' },
          { id: 'desc' },
        ],
        select: {
          id: true,
          receiptNo: true,
          date: true,
          customerId: true,
          amount: true,
          paymentTypeId: true,
          reference: true,
          remarks: true,
          customer: {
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
          allocations: {
            orderBy: { id: 'asc' },
            select: {
              id: true,
              saleId: true,
              amount: true,
              sale: {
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
      this.prisma.salesReturn.groupBy({
        by: ['saleId'],
        where: { saleId: { not: null } },
        _sum: { totalAmount: true },
      }),
    ]);

    const returnsMap = new Map<number, number>();
    for (const r of returnsBySale) {
      if (r.saleId) returnsMap.set(r.saleId, Number(r._sum.totalAmount) || 0);
    }

    const chronological = [...receipts].sort((a, b) => {
      const timeDiff = new Date(a.date).getTime() - new Date(b.date).getTime();
      return timeDiff !== 0 ? timeDiff : a.id - b.id;
    });

    const cumulativeBySale = new Map<number, number>();
    const cumulativeByOB = new Map<number, number>();
    const allocMeta = new Map<number, { cumulativePaid: number; outstandingAfter: number }>();

    for (const r of chronological) {
      for (const a of r.allocations || []) {
        const amt = Number(a.amount) || 0;
        if (a.saleId) {
          const prev = cumulativeBySale.get(a.saleId) || 0;
          const next = Number((prev + amt).toFixed(2));
          cumulativeBySale.set(a.saleId, next);

          const origAmt = Number(a.sale?.grandTotal || 0);
          const retAmt = returnsMap.get(a.saleId) || 0;
          const outstandingAfter = Math.max(0, Number((origAmt - retAmt - next).toFixed(2)));
          allocMeta.set(a.id, { cumulativePaid: next, outstandingAfter });
        } else {
          const prev = cumulativeByOB.get(r.customerId) || 0;
          const next = Number((prev + amt).toFixed(2));
          cumulativeByOB.set(r.customerId, next);

          const origAmt = Number(r.customer?.openingBalance || amt);
          const outstandingAfter = Math.max(0, Number((origAmt - next).toFixed(2)));
          allocMeta.set(a.id, { cumulativePaid: next, outstandingAfter });
        }
      }
    }

    return receipts.map((r) => ({
      ...r,
      allocations: (r.allocations || []).map((a) => {
        const meta = allocMeta.get(a.id);
        return {
          ...a,
          cumulativePaid: meta?.cumulativePaid ?? (Number(a.amount) || 0),
          outstandingAfter: meta?.outstandingAfter ?? 0,
        };
      }),
    }));
  }

  async getBalance(customerId: number, excludeReceiptId?: number) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
    });

    if (!customer) {
      throw new BadRequestException('Customer not found');
    }

    const creditMode = await this.prisma.paymentMode.findFirst({
      where: { name: { equals: 'Credit', mode: 'insensitive' } },
    });
    const creditModeId = creditMode?.id || -1;

    const [sales, receipts, salesReturns] = await Promise.all([
      this.prisma.sale.aggregate({
        where: {
          customerId,
          paymentModeId: creditModeId,
        },
        _sum: { grandTotal: true },
      }),
      this.prisma.customerReceipt.aggregate({
        where: {
          customerId,
          ...(excludeReceiptId ? { id: { not: excludeReceiptId } } : {}),
        },
        _sum: { amount: true },
      }),
      this.prisma.salesReturn.aggregate({
        where: { customerId },
        _sum: { totalAmount: true },
      }),
    ]);

    const totalReturns = Number(salesReturns._sum.totalAmount) || 0;
    const openingBalance = Number(customer.openingBalance) || 0;
    const isOpeningCredit = customer.openingBalanceType === 'Cr';
    const isOpeningDebit = customer.openingBalanceType === 'Dr';

    let totalOwed = 0;
    if (isOpeningDebit) totalOwed += openingBalance;
    if (isOpeningCredit) totalOwed -= openingBalance;

    const totalSales = Number(sales._sum.grandTotal) || 0;
    const totalCollected = Number(receipts._sum.amount) || 0;

    const balance = Number((totalOwed + totalSales - totalCollected - totalReturns).toFixed(2));

    return { balance, totalReturns };
  }

  async generateReceiptNo() {
    return this.prisma.$transaction(async (tx) => this.getNextReceiptNoFromTx(tx));
  }

  async getUnpaidBills(customerId: number, excludeReceiptId?: number) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
    });

    if (!customer) {
      throw new BadRequestException('Customer not found');
    }

    const [allReceipts, salesReturns, creditMode, excludedAllocRows] = await Promise.all([
      this.prisma.customerReceipt.findMany({
        where: { customerId },
        include: { allocations: true },
      }),
      this.prisma.salesReturn.findMany({
        where: { customerId },
      }),
      this.prisma.paymentMode.findFirst({
        where: { name: { equals: 'Credit', mode: 'insensitive' } },
      }),
      excludeReceiptId
        ? this.prisma.customerReceiptAllocation.findMany({
            where: { customerReceiptId: excludeReceiptId },
          })
        : Promise.resolve([] as Array<{ saleId: number | null; amount: Prisma.Decimal }>),
    ]);

    const excludedAllocations: Record<string | number, number> = {};
    excludedAllocRows.forEach((a) => {
      if (a.saleId) {
        excludedAllocations[a.saleId] = Number(a.amount);
      } else {
        excludedAllocations['OB'] = Number(a.amount);
      }
    });

    const openingBalance = Number(customer.openingBalance) || 0;
    const isOpeningDebit = customer.openingBalanceType === 'Dr';
    const isOpeningCredit = customer.openingBalanceType === 'Cr';

    let totalOldUnallocatedCollected = 0;
    const mappedAllocations: Record<string | number, number> = {};

    for (const r of allReceipts) {
      if (excludeReceiptId && r.id === excludeReceiptId) continue;
      const receiptAmount = Number(r.amount) || 0;
      if (!r.allocations || r.allocations.length === 0) {
        totalOldUnallocatedCollected += receiptAmount;
      } else {
        const rawAllocSum = r.allocations.reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
        const factor = rawAllocSum > receiptAmount && rawAllocSum > 0 ? receiptAmount / rawAllocSum : 1;
        let effectiveAllocSum = 0;

        for (const a of r.allocations) {
          const amt = (Number(a.amount) || 0) * factor;
          effectiveAllocSum += amt;

          if (a.saleId) {
            mappedAllocations[a.saleId] = (mappedAllocations[a.saleId] || 0) + amt;
          } else {
            if (isOpeningDebit && openingBalance > 0) {
              mappedAllocations['OB'] = (mappedAllocations['OB'] || 0) + amt;
            } else {
              totalOldUnallocatedCollected += amt;
            }
          }
        }

        const unallocated = receiptAmount - effectiveAllocSum;
        if (unallocated > 0.009) {
          totalOldUnallocatedCollected += unallocated;
        }
      }
    }

    const mappedReturns: Record<number, number> = {};
    let unmappedReturns = 0;

    salesReturns.forEach((sr) => {
      const amt = Number(sr.totalAmount) || 0;
      if (sr.saleId) {
        mappedReturns[sr.saleId] = (mappedReturns[sr.saleId] || 0) + amt;
      } else {
        unmappedReturns += amt;
      }
    });

    totalOldUnallocatedCollected += unmappedReturns;

    const bills: any[] = [];

    if (isOpeningDebit && openingBalance > 0) {
      const obAllocated = mappedAllocations['OB'] || 0;
      bills.push({
        id: 'OB',
        entryNo: 'Opening Balance',
        date: customer.createdAt,
        total: openingBalance,
        returned: 0,
        allocated: obAllocated,
        received: obAllocated,
        pending: Math.max(0, Number((openingBalance - obAllocated).toFixed(2))),
        isOpeningBalance: true,
      });
    } else if (isOpeningCredit && openingBalance > 0) {
      totalOldUnallocatedCollected += openingBalance;
    }

    const creditModeId = creditMode?.id || -1;

    const sales = await this.prisma.sale.findMany({
      where: {
        customerId,
        paymentModeId: creditModeId,
      },
      orderBy: { date: 'asc' },
    });

    for (const sale of sales) {
      const billTotal = Number(sale.grandTotal) || 0;
      const returnedAmt = mappedReturns[sale.id] || 0;
      const allocatedAmt = mappedAllocations[sale.id] || 0;
      // Preserve NASA's excess rollover so bill-by-bill totals stay aligned with overall balance
      const netPendingRaw = Number((billTotal - returnedAmt - allocatedAmt).toFixed(2));
      let initialPending = 0;
      if (netPendingRaw < 0) {
        totalOldUnallocatedCollected += Math.abs(netPendingRaw);
      } else {
        initialPending = netPendingRaw;
      }

      bills.push({
        id: sale.id,
        entryNo: sale.invoiceNo,
        date: sale.date,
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

      const currentTotalCollected = Number(totalOldUnallocatedCollected.toFixed(2));

      if (currentTotalCollected >= remainingPending) {
        bill.received = Number((bill.received + remainingPending).toFixed(2));
        bill.pending = 0;
        totalOldUnallocatedCollected = Number((totalOldUnallocatedCollected - remainingPending).toFixed(2));
      } else if (currentTotalCollected > 0 && currentTotalCollected < remainingPending) {
        bill.received = Number((bill.received + currentTotalCollected).toFixed(2));
        bill.pending = Number((remainingPending - currentTotalCollected).toFixed(2));
        totalOldUnallocatedCollected = 0;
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

    const [customers, creditMode] = await Promise.all([
      this.prisma.customer.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.paymentMode.findFirst({
        where: { name: { equals: 'Credit', mode: 'insensitive' } },
      }),
    ]);
    const creditModeId = creditMode?.id || -1;

    const [
      preSalesGrouped,
      preReceiptsGrouped,
      preReturnsGrouped,
      salesGrouped,
      receiptsGrouped,
      returnsGrouped,
    ] = await Promise.all([
      start
        ? this.prisma.sale.groupBy({
            by: ['customerId'],
            where: { paymentModeId: creditModeId, date: { lt: start } },
            _sum: { grandTotal: true },
          })
        : Promise.resolve([] as any[]),
      start
        ? this.prisma.customerReceipt.groupBy({
            by: ['customerId'],
            where: { date: { lt: start } },
            _sum: { amount: true },
          })
        : Promise.resolve([] as any[]),
      start
        ? this.prisma.salesReturn.groupBy({
            by: ['customerId'],
            where: { date: { lt: start } },
            _sum: { totalAmount: true },
          })
        : Promise.resolve([] as any[]),
      this.prisma.sale.groupBy({
        by: ['customerId'],
        where: {
          paymentModeId: creditModeId,
          ...(hasDateFilter ? { date: dateFilter } : {}),
        },
        _sum: { grandTotal: true },
      }),
      this.prisma.customerReceipt.groupBy({
        by: ['customerId'],
        where: hasDateFilter ? { date: dateFilter } : undefined,
        _sum: { amount: true },
      }),
      this.prisma.salesReturn.groupBy({
        by: ['customerId'],
        where: hasDateFilter ? { date: dateFilter } : undefined,
        _sum: { totalAmount: true },
      }),
    ]);

    const toMap = (rows: any[], field: string) => {
      const m = new Map<number, number>();
      for (const r of rows) {
        m.set(r.customerId, Number(r._sum?.[field]) || 0);
      }
      return m;
    };

    const preSalesMap = toMap(preSalesGrouped, 'grandTotal');
    const preReceiptsMap = toMap(preReceiptsGrouped, 'amount');
    const preReturnsMap = toMap(preReturnsGrouped, 'totalAmount');
    const salesMap = toMap(salesGrouped, 'grandTotal');
    const receiptsMap = toMap(receiptsGrouped, 'amount');
    const returnsMap = toMap(returnsGrouped, 'totalAmount');

    return customers.map((c) => {
      let forwardingBalance = 0;
      const openingBal = Number(c.openingBalance) || 0;
      if (c.openingBalanceType === 'Dr') forwardingBalance += openingBal;
      if (c.openingBalanceType === 'Cr') forwardingBalance -= openingBal;

      if (start) {
        forwardingBalance += preSalesMap.get(c.id) || 0;
        forwardingBalance -= preReceiptsMap.get(c.id) || 0;
        forwardingBalance -= preReturnsMap.get(c.id) || 0;
      }

      const displayOpeningBalance = Math.abs(forwardingBalance);
      const displayOpeningBalanceType = forwardingBalance >= 0 ? 'Dr' : 'Cr';

      const totalSales = salesMap.get(c.id) || 0;
      const totalReceipts = receiptsMap.get(c.id) || 0;
      const totalReturns = returnsMap.get(c.id) || 0;
      const netPending = forwardingBalance + totalSales - totalReceipts - totalReturns;

      return {
        customerId: c.id,
        customerName: c.name,
        phone: c.phone || '-',
        openingBalance: Number(displayOpeningBalance.toFixed(2)),
        openingBalanceType: displayOpeningBalanceType,
        totalSales: Number(totalSales.toFixed(2)),
        totalReceipts: Number(totalReceipts.toFixed(2)),
        totalReturns: Number(totalReturns.toFixed(2)),
        netPending: Number(netPending.toFixed(2)),
      };
    });
  }
}
