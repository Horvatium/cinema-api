// Prestavitev predstave (PUT /api/screenings/:id) ukine stari termin, a ni
// odpoved: rezervacije ostanejo potrjene, kupci pa dobijo obvestilo o novem terminu
const request = require('supertest');
const stripe = require('stripe')();
const app = require('../src/app');
const email = require('../src/email');
const push = require('../src/push');
const { podaljsajSpored } = require('../src/spored');
const { potrdiPlacilo } = require('../src/potrditev');
const { resetData } = require('./db-utils');
const { db, bearer, ADMIN_ID, CUSTOMER_ID, seatIds } = require('./helpers');

// Prava predloga e-pošte (requireActual spodaj) pošilja prek tega nadomestka
const mockPoslji = jest.fn(async () => ({ data: { id: 'test' }, error: null }));
jest.mock('resend', () => ({
    Resend: class {
        emails = { send: (...args) => mockPoslji(...args) };
    },
}));

const ZETON = 'ExponentPushToken[test]';

const URA = 60 * 60 * 1000;
const DAN = 24 * URA;

// Sreda opoldne v Ljubljani; petki so 5., 12. in 19. marca 2027
const SREDA = new Date('2027-03-10T11:00:00Z');
const PETEK = '2027-03-12 20:00:00';
const SOBOTA = '2027-03-13 20:00:00';

// Ustavljena je samo ura (Date), časovniki tečejo naprej zaradi baze in HTTP
const nastaviUro = (datum) =>
    jest.useFakeTimers({
        now: datum,
        doNotFake: [
            'hrtime',
            'nextTick',
            'performance',
            'queueMicrotask',
            'setImmediate',
            'clearImmediate',
            'setInterval',
            'clearInterval',
            'setTimeout',
            'clearTimeout',
        ],
    });

let petkova;

const konec = (zacetek) => zacetek.replace('20:00', '22:00');

const dodaj = async (zacetek) => {
    const [r] = await db.query(
        'INSERT INTO screenings (film_id, room_id, start_time, end_time, price) VALUES (1, 1, ?, ?, 7.00)',
        [zacetek, konec(zacetek)]
    );
    return r.insertId;
};

const uredi = (id, sprememba) =>
    request(app).put(`/api/screenings/${id}`).set(bearer(ADMIN_ID, 'admin')).send(sprememba);

const prestavi = (id, zacetek, dvorana = 1) =>
    uredi(id, { film_id: 1, room_id: dvorana, start_time: zacetek, end_time: konec(zacetek) });

// Rezervira sedeže v dvorani 1; `minut` je veljavnost zadržanja (pending)
const rezerviraj = async (kupec, sedezi, status = 'confirmed', minut = 10) => {
    const [r] = await db.query(
        `INSERT INTO reservations (user_id, screening_id, status, total_price, expires_at)
         VALUES (?, ?, ?, ?, IF(? = 'pending', NOW() + INTERVAL ? MINUTE, NULL))`,
        [kupec, petkova, status, 7 * sedezi.length, status, minut]
    );
    await db.query(
        `INSERT INTO reservation_seats (reservation_id, seat_id)
         SELECT ?, id FROM seats WHERE room_id = 1 AND CONCAT(row_label, seat_number) IN (?)`,
        [r.insertId, sedezi]
    );
    return r.insertId;
};

// Sedeži rezervacije kot "dvorana oznaka"
const sedeziRezervacije = async (id) => {
    const [rows] = await db.query(
        `SELECT CONCAT(room_id, ' ', row_label, seat_number) AS sedez
         FROM reservation_seats JOIN seats ON seats.id = seat_id
         WHERE reservation_id = ? ORDER BY row_label, seat_number`,
        [id]
    );
    return rows.map((r) => r.sedez);
};

// Plačilo, kot ga Stripe sporoči za zadržanje
const placaj = (rezervacija, kupec) =>
    potrdiPlacilo(
        {
            id: 'pi_test',
            amount: 1400,
            metadata: { reservation_id: rezervacija, user_id: kupec, screening_id: petkova },
        },
        { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    );

const nicPoslano = () => {
    for (const poslji of [...Object.values(email), ...Object.values(push)]) {
        expect(poslji).not.toHaveBeenCalled();
    }
};

// Vse predstave kot "dvorana začetek aktivna"
const spored = async () => {
    const [rows] = await db.query('SELECT * FROM screenings ORDER BY start_time, active, id');
    return rows.map(
        (r) => `${r.room_id} ${r.start_time.toISOString().slice(0, 16)} ${r.active ? 'da' : 'ne'}`
    );
};

// Kot strežnik: podaljšaj spored vsako uro v naslednjih `dni` dneh
const teciVsakoUro = async (dni) => {
    for (let t = 0; t <= dni * DAN; t += URA) {
        nastaviUro(new Date(SREDA.getTime() + t));
        await podaljsajSpored();
    }
};

beforeEach(async () => {
    await resetData();
    await db.query('DELETE FROM screenings');
    jest.clearAllMocks();
    nastaviUro(SREDA);
    await db.query('UPDATE users SET push_token = IF(id = ?, ?, NULL)', [CUSTOMER_ID, ZETON]);
    await dodaj('2027-03-05 20:00:00');
    petkova = await dodaj(PETEK);
});
afterEach(() => jest.useRealTimers());
afterAll(() => db.end());

describe('prestavitev predstave', () => {
    it('s petka na soboto ohrani rezervacijo, petek pa se ne vrne', async () => {
        const rezervacija = await rezerviraj(CUSTOMER_ID, ['A1']);

        const res = await prestavi(petkova, SOBOTA);
        expect(res.status).toBe(200);
        expect(res.body.affectedReservations).toBe(1);

        // Do petka, 19. marca, zvečer: mimo sta stari petkov in novi sobotni termin
        await teciVsakoUro(9.5);

        expect(await spored()).toEqual([
            '1 2027-03-05T20:00 da',
            '1 2027-03-12T20:00 ne',
            '1 2027-03-13T20:00 da',
            '1 2027-03-20T20:00 da',
        ]);

        // Prestavitev ni odpoved, samodejni spored pa ne pošilja ničesar
        expect(email.sendScreeningMoved).toHaveBeenCalledTimes(1);
        expect(push.sendPushNotification).toHaveBeenCalledTimes(1);
        expect(email.sendScreeningDeleted).not.toHaveBeenCalled();
        expect(stripe.refunds.create).not.toHaveBeenCalled();
        const [rezervacije] = await db.query('SELECT id, screening_id, status FROM reservations');
        expect(rezervacije).toEqual([
            { id: rezervacija, screening_id: petkova, status: 'confirmed' },
        ]);
    });

    it('neaktivne predstave na starem terminu ne pokaže in je ne pusti odpovedati', async () => {
        await prestavi(petkova, SOBOTA);
        const [[{ id }]] = await db.query('SELECT id FROM screenings WHERE active = 0');

        const seznam = await request(app).get('/api/screenings').set(bearer(ADMIN_ID, 'admin'));
        expect(seznam.body.map((s) => s.id)).toEqual([petkova]);
        expect((await request(app).get(`/api/screenings/${id}/seats`)).status).toBe(404);

        const odpoved = await request(app)
            .delete(`/api/screenings/${id}`)
            .set(bearer(ADMIN_ID, 'admin'));
        expect(odpoved.status).toBe(404);
        expect(email.sendScreeningDeleted).not.toHaveBeenCalled();
    });

    it('v drugo dvorano ukine termin v stari dvorani', async () => {
        await prestavi(petkova, PETEK, 2);
        await teciVsakoUro(3);

        expect(await spored()).toEqual([
            '1 2027-03-05T20:00 da',
            '1 2027-03-12T20:00 ne',
            '2 2027-03-12T20:00 da',
            '2 2027-03-19T20:00 da',
        ]);
    });

    it('sprememba cene ali filma termina ne ukine', async () => {
        const res = await uredi(petkova, {
            film_id: 2,
            room_id: 1,
            start_time: PETEK,
            end_time: konec(PETEK),
            price: 9,
        });
        expect(res.status).toBe(200);
        await teciVsakoUro(3);

        expect(await spored()).toEqual([
            '1 2027-03-05T20:00 da',
            '1 2027-03-12T20:00 da',
            '1 2027-03-19T20:00 da',
        ]);
    });

    it('drugam in nazaj ohrani prvotni termin', async () => {
        await prestavi(petkova, SOBOTA);
        await prestavi(petkova, PETEK);
        await teciVsakoUro(5);

        const aktivne = (await spored()).filter((r) => r.endsWith('da'));
        expect(aktivne).toEqual([
            '1 2027-03-05T20:00 da',
            '1 2027-03-12T20:00 da',
            '1 2027-03-19T20:00 da',
        ]);
    });

    it('zavrnjena zaradi zasedene dvorane ne spremeni ničesar', async () => {
        await dodaj(SOBOTA);
        const prej = await spored();

        expect((await prestavi(petkova, SOBOTA)).status).toBe(409);
        expect(await spored()).toEqual(prej);
    });

    describe('menjava dvorane', () => {
        // Dvorana 1 ima vrste A-F po 10 sedežev, dvorana 2 pa A-E po 8

        it('prenese D5 in D6 v novo dvorano, kjer ju nihče drug ne more kupiti', async () => {
            const rezervacija = await rezerviraj(CUSTOMER_ID, ['D5', 'D6']);

            expect((await prestavi(petkova, PETEK, 2)).status).toBe(200);
            expect(await sedeziRezervacije(rezervacija)).toEqual(['2 D5', '2 D6']);

            const { body: sedezi } = await request(app).get(`/api/screenings/${petkova}/seats`);
            expect(sedezi).toHaveLength(40);
            expect(
                sedezi.filter((s) => s.status === 'taken').map((s) => s.row_label + s.seat_number)
            ).toEqual(['D5', 'D6']);

            const [d5, d6, d7] = await seatIds(2, 'D', [5, 6, 7]);
            const kupi = (pot, sedez) =>
                request(app)
                    .post(pot)
                    .set(bearer(ADMIN_ID, 'admin'))
                    .send({ screening_id: petkova, seat_ids: [sedez] });
            expect((await kupi('/api/reservations', d5)).status).toBe(409);
            expect((await kupi('/api/payments/create-intent', d6)).status).toBe(409);
            expect((await kupi('/api/reservations', d7)).status).toBe(201);
        });

        it('prenese tudi rezervacijo v teku plačila, ki se nato potrdi', async () => {
            const zadrzanje = await rezerviraj(CUSTOMER_ID, ['D5', 'D6'], 'pending');

            expect((await prestavi(petkova, PETEK, 2)).status).toBe(200);
            expect(await sedeziRezervacije(zadrzanje)).toEqual(['2 D5', '2 D6']);

            expect((await placaj(zadrzanje, CUSTOMER_ID)).izid).toBe('potrjena');
            expect(await sedeziRezervacije(zadrzanje)).toEqual(['2 D5', '2 D6']);
        });

        it('brez sedeža v novi dvorani se zavrne in vse ostane nespremenjeno', async () => {
            await rezerviraj(CUSTOMER_ID, ['D5', 'F2']);
            await rezerviraj(ADMIN_ID, ['A10', 'A9'], 'pending');
            await rezerviraj(ADMIN_ID, ['B1'], 'pending', -5);
            const stanje = () =>
                Promise.all(
                    ['screenings', 'reservations', 'reservation_seats'].map(
                        async (t) => (await db.query(`SELECT * FROM ${t} ORDER BY id`))[0]
                    )
                );
            const prej = await stanje();

            const res = await prestavi(petkova, SOBOTA, 2);

            expect(res.status).toBe(409);
            expect(res.body.message).toMatch(/Dvorana 2.*manjkajo.*: A9, A10, F2\.$/);
            expect(await stanje()).toEqual(prej);
            nicPoslano();
        });

        it('preklicana rezervacija menjave ne ovira', async () => {
            await rezerviraj(CUSTOMER_ID, ['F10'], 'canceled');

            expect((await prestavi(petkova, PETEK, 2)).status).toBe(200);
        });

        it('poteklo zadržanje menjave ne ovira, zapoznelo plačilo pa se vrne', async () => {
            const poteklo = await rezerviraj(CUSTOMER_ID, ['F10'], 'pending', -5);

            expect((await prestavi(petkova, PETEK, 2)).status).toBe(200);

            expect((await placaj(poteklo, CUSTOMER_ID)).izid).toBe('vrnjeno');
            expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
        });
    });

    describe('obvestilo kupcem', () => {
        it('dobi vsak kupec s potrjeno rezervacijo enkrat, z novim terminom in dvorano', async () => {
            await rezerviraj(CUSTOMER_ID, ['D6']);
            await rezerviraj(CUSTOMER_ID, ['D5']);
            // Skrbnik je tu kupec brez žetona za potisna obvestila
            await rezerviraj(ADMIN_ID, ['A1']);

            await prestavi(petkova, SOBOTA, 2);

            const [[dvorana]] = await db.query('SELECT name FROM rooms WHERE id = 2');
            const [[film]] = await db.query('SELECT title FROM films WHERE id = 1');
            const [kupci] = await db.query('SELECT email FROM users WHERE id IN (?) ORDER BY id', [
                [ADMIN_ID, CUSTOMER_ID],
            ]);

            const klici = email.sendScreeningMoved.mock.calls;
            expect(klici.map(([kupec]) => kupec.email).sort()).toEqual(
                kupci.map((k) => k.email).sort()
            );
            for (const [, naslov, prej, zdaj] of klici) {
                expect(naslov).toBe(film.title);
                expect(prej.start_time.toISOString()).toBe('2027-03-12T20:00:00.000Z');
                expect(zdaj.start_time.toISOString()).toBe('2027-03-13T20:00:00.000Z');
                expect(zdaj.room_name).toBe(dvorana.name);
            }
            expect(klici.map((klic) => klic[4]).sort()).toEqual(['A1', 'D5, D6']);

            expect(push.sendPushNotification).toHaveBeenCalledTimes(1);
            const [zeton, naslov, besedilo] = push.sendPushNotification.mock.calls[0];
            expect(zeton).toBe(ZETON);
            expect(naslov).toContain('Predstava je prestavljena');
            expect(besedilo).toContain(film.title);
            expect(besedilo).toMatch(/sobota, 13\. marec.*20:00/);
            expect(besedilo).toContain(dvorana.name);
        });

        it('se pošlje tudi, če se spremeni samo dvorana ali samo ura', async () => {
            await rezerviraj(CUSTOMER_ID, ['A1']);

            await prestavi(petkova, PETEK, 2);
            expect(email.sendScreeningMoved).toHaveBeenCalledTimes(1);

            await uredi(petkova, { start_time: '2027-03-12 20:30:00' });
            expect(email.sendScreeningMoved).toHaveBeenCalledTimes(2);
            expect(push.sendPushNotification).toHaveBeenCalledTimes(2);
        });

        it('se ne pošlje ob spremembi samo filma ali cene', async () => {
            await rezerviraj(CUSTOMER_ID, ['A1']);

            const res = await uredi(petkova, {
                film_id: 2,
                room_id: 1,
                start_time: PETEK,
                end_time: konec(PETEK),
                price: 9,
            });

            expect(res.status).toBe(200);
            expect(res.body.affectedReservations).toBe(1);
            nicPoslano();
        });

        it('se ne pošlje za preklicane rezervacije in nedokončana plačila', async () => {
            await rezerviraj(CUSTOMER_ID, ['A1'], 'canceled');
            await rezerviraj(ADMIN_ID, ['A2'], 'pending');

            expect((await prestavi(petkova, SOBOTA)).status).toBe(200);
            nicPoslano();
        });

        it('se ne pošlje, če je prestavitev zavrnjena', async () => {
            await rezerviraj(CUSTOMER_ID, ['A1']);
            await dodaj(SOBOTA);

            expect((await prestavi(petkova, SOBOTA)).status).toBe(409);
            nicPoslano();
        });

        it('v e-pošti navede nov termin, dvorano, sedeže in prejšnji termin', async () => {
            process.env.RESEND_API_KEY = 're_test';
            process.env.EMAIL_FROM = 'kino@example.com';
            try {
                await jest
                    .requireActual('../src/email')
                    .sendScreeningMoved(
                        { first_name: 'Ana', email: 'ana@example.com' },
                        'Arrival',
                        { start_time: new Date('2027-03-12T20:00:00Z'), room_name: 'Dvorana 1' },
                        { start_time: new Date('2027-03-13T18:30:00Z'), room_name: 'Dvorana 2' },
                        'D5, D6'
                    );
            } finally {
                process.env.RESEND_API_KEY = '';
                process.env.EMAIL_FROM = '';
            }

            expect(mockPoslji).toHaveBeenCalledTimes(1);
            const { to, subject, html } = mockPoslji.mock.calls[0][0];
            expect(to).toBe('ana@example.com');
            expect(subject).toBe('📅 Predstava je prestavljena — Arrival');
            expect(html).toContain('sobota, 13. marec 2027 ob 18:30');
            expect(html).toContain('Dvorana 2');
            expect(html).toMatch(/sedeži pa ostanejo isti/);
            expect(html).toContain('D5, D6');
            expect(html).toContain('petek, 12. marec 2027 ob 20:00, Dvorana 1');
        });
    });
});
