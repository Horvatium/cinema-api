// Prestavitev predstave (PUT /api/screenings/:id) ukine stari termin, a ni
// odpoved: nikogar ne obvesti in rezervacij se ne dotakne
const request = require('supertest');
const stripe = require('stripe')();
const app = require('../src/app');
const email = require('../src/email');
const push = require('../src/push');
const { podaljsajSpored } = require('../src/spored');
const { resetData } = require('./db-utils');
const { db, bearer, ADMIN_ID, CUSTOMER_ID, seatIds } = require('./helpers');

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

let petkova;

beforeEach(async () => {
    await resetData();
    await db.query('DELETE FROM screenings');
    jest.clearAllMocks();
    nastaviUro(SREDA);
    await dodaj('2027-03-05 20:00:00');
    petkova = await dodaj(PETEK);
});
afterEach(() => jest.useRealTimers());
afterAll(() => db.end());

describe('prestavitev predstave', () => {
    it('s petka na soboto nikogar ne obvesti, petek pa se ne vrne', async () => {
        await db.query("UPDATE users SET push_token = 'ExponentPushToken[test]' WHERE id = ?", [
            CUSTOMER_ID,
        ]);
        const [sedez] = await seatIds(1, 'A', [1]);
        const [{ insertId: rezervacija }] = await db.query(
            "INSERT INTO reservations (user_id, screening_id, status, total_price) VALUES (?, ?, 'confirmed', 7.00)",
            [CUSTOMER_ID, petkova]
        );
        await db.query('INSERT INTO reservation_seats (reservation_id, seat_id) VALUES (?, ?)', [
            rezervacija,
            sedez,
        ]);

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

        const obvestila = [...Object.values(email), ...Object.values(push)];
        for (const poslji of obvestila) expect(poslji).not.toHaveBeenCalled();
        expect(stripe.refunds.create).not.toHaveBeenCalled();
        const [rezervacije] = await db.query('SELECT id, screening_id, status FROM reservations');
        expect(rezervacije).toEqual([
            { id: rezervacija, screening_id: petkova, status: 'confirmed' },
        ]);

        // Za primerjavo: prava odpoved iste predstave stranko obvesti
        await request(app).delete(`/api/screenings/${petkova}`).set(bearer(ADMIN_ID, 'admin'));
        expect(email.sendScreeningDeleted).toHaveBeenCalledTimes(1);
        expect(push.sendPushNotification).toHaveBeenCalledTimes(1);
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
});
