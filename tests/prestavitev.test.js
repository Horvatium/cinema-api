// Prestavitev predstave (PUT /api/screenings/:id) ukine stari termin, a ni
// odpoved: rezervacije ostanejo potrjene, kupci pa dobijo obvestilo o novem terminu
const request = require('supertest');
const stripe = require('stripe')();
const app = require('../src/app');
const email = require('../src/email');
const push = require('../src/push');
const { podaljsajSpored } = require('../src/spored');
const { resetData } = require('./db-utils');
const { db, bearer, ADMIN_ID, CUSTOMER_ID } = require('./helpers');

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

const rezerviraj = async (kupec, status = 'confirmed') => {
    const [r] = await db.query(
        'INSERT INTO reservations (user_id, screening_id, status, total_price) VALUES (?, ?, ?, 7.00)',
        [kupec, petkova, status]
    );
    return r.insertId;
};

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
        const rezervacija = await rezerviraj(CUSTOMER_ID);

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

    describe('obvestilo kupcem', () => {
        it('dobi vsak kupec s potrjeno rezervacijo enkrat, z novim terminom in dvorano', async () => {
            await rezerviraj(CUSTOMER_ID);
            await rezerviraj(CUSTOMER_ID);
            // Skrbnik je tu kupec brez žetona za potisna obvestila
            await rezerviraj(ADMIN_ID);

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

            expect(push.sendPushNotification).toHaveBeenCalledTimes(1);
            const [zeton, naslov, besedilo] = push.sendPushNotification.mock.calls[0];
            expect(zeton).toBe(ZETON);
            expect(naslov).toContain('Predstava je prestavljena');
            expect(besedilo).toContain(film.title);
            expect(besedilo).toMatch(/sobota, 13\. marec.*20:00/);
            expect(besedilo).toContain(dvorana.name);
        });

        it('se pošlje tudi, če se spremeni samo dvorana ali samo ura', async () => {
            await rezerviraj(CUSTOMER_ID);

            await prestavi(petkova, PETEK, 2);
            expect(email.sendScreeningMoved).toHaveBeenCalledTimes(1);

            await uredi(petkova, { start_time: '2027-03-12 20:30:00' });
            expect(email.sendScreeningMoved).toHaveBeenCalledTimes(2);
            expect(push.sendPushNotification).toHaveBeenCalledTimes(2);
        });

        it('se ne pošlje ob spremembi samo filma ali cene', async () => {
            await rezerviraj(CUSTOMER_ID);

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
            await rezerviraj(CUSTOMER_ID, 'canceled');
            await rezerviraj(ADMIN_ID, 'pending');

            expect((await prestavi(petkova, SOBOTA)).status).toBe(200);
            nicPoslano();
        });

        it('se ne pošlje, če je prestavitev zavrnjena', async () => {
            await rezerviraj(CUSTOMER_ID);
            await dodaj(SOBOTA);

            expect((await prestavi(petkova, SOBOTA)).status).toBe(409);
            nicPoslano();
        });

        it('v e-pošti navede nov termin, dvorano in prejšnji termin', async () => {
            process.env.RESEND_API_KEY = 're_test';
            process.env.EMAIL_FROM = 'kino@example.com';
            try {
                await jest
                    .requireActual('../src/email')
                    .sendScreeningMoved(
                        { first_name: 'Ana', email: 'ana@example.com' },
                        'Arrival',
                        { start_time: new Date('2027-03-12T20:00:00Z'), room_name: 'Dvorana 1' },
                        { start_time: new Date('2027-03-13T18:30:00Z'), room_name: 'Dvorana 2' }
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
            expect(html).toContain('petek, 12. marec 2027 ob 20:00, Dvorana 1');
        });
    });
});
