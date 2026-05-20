const express = require('express');
const { Pool } = require('pg');
const { MongoClient, ObjectId } = require('mongodb');

const app = express();
const PORT = 3000;

// =========================================================================
// 1. CONFIGURACIONES DE MIDDLEWARES Y ENRUTAMIENTO ESTÁTICO
// =========================================================================
app.use(express.json());             
app.use(express.static('public'));   

// =========================================================================
// 2. CONFIGURACIÓN DE LOS DRIVERS DE LAS BASES DE DATOS
// =========================================================================

// CONFIGURACIÓN DE POSTGRESQL (El Contador Estricto)
const poolPostgres = new Pool({
    user: 'postgres',
    host: 'localhost',
    database: 'supermercado_db',
    password: 'admin', 
    port: 5432,
});

// CONFIGURACIÓN DE MONGODB (El Bodeguero Flexible)
const urlMongo = 'mongodb://localhost:27017';
const clienteMongo = new MongoClient(urlMongo);
const dbMongoName = 'supermercado_db';
let bodegaMongo;

async function conectarBodega() {
    try {
        await clienteMongo.connect();
        bodegaMongo = clienteMongo.db(dbMongoName);
        console.log('✅ CONEXIÓN ROBUSTA: El backend se enlazó con MongoDB (Bodega NoSQL).');
    } catch (error) {
        console.error('❌ ERROR CRÍTICO EN MONGODB:', error.message);
    }
}

// =========================================================================
// 3. API ENDPOINTS (CONTROLADORES ACTUALIZADOS Y SEGUROS)
// =========================================================================

// --- ENDPOINT 1: Consulta Híbrida Cruzada (GET /api/pedidos/:id) ---
app.get('/api/pedidos/:id', async (req, res) => {
    try {
        const idPedido = req.params.id;
        console.log(`\n--- 🛒 Consulta híbrida solicitada para el Pedido ID: ${idPedido} ---`);

        const consultaSQL = `
            SELECT p.pedido_id, u.nombre AS cliente, dp.producto_id, dp.cantidad, dp.precio_unitario
            FROM pedidos p
            JOIN usuarios u ON p.usuario_id = u.usuario_id
            JOIN detalles_pedido dp ON p.pedido_id = dp.pedido_id
            WHERE p.pedido_id = $1;
        `;
        const resultadoPostgres = await poolPostgres.query(consultaSQL, [idPedido]);

        if (resultadoPostgres.rows.length === 0) {
            return res.status(404).json({ 
                error: 'Consulta fallida',
                detalle: `El pedido N° ${idPedido} no existe en PostgreSQL.` 
            });
        }

        const cliente = resultadoPostgres.rows[0].cliente;
        let totalPedido = 0;
        let itemsProcesados = [];

        for (const fila of resultadoPostgres.rows) {
            const subtotal = fila.cantidad * parseFloat(fila.precio_unitario);
            totalPedido += subtotal;

            // Búsqueda elástica en MongoDB usando el ObjectId
            const productoMongo = await bodegaMongo.collection('productos').findOne({ 
                _id: new ObjectId(fila.producto_id) 
            });

            itemsProcesados.push({
                producto_id_sql: fila.producto_id,
                amount: fila.cantidad,
                precio_unitario: parseFloat(fila.precio_unitario),
                subtotal: subtotal,
                detalles_nosql: productoMongo ? {
                    nombre: productoMongo.nombre,
                    categoria: productoMongo.categoria,
                    stock_actual: productoMongo.stock, // Mostramos las existencias actuales en tiempo real
                    atributos_dinamicos: productoMongo.especificaciones || {}
                } : "⚠️ NoSQL: El producto fue eliminado del catálogo de MongoDB."
            });
        }

        res.json({
            pedido_id: parseInt(idPedido),
            cliente_comprador: cliente,
            total_facturado_sql: totalPedido,
            productos_adquiridos: itemsProcesados
        });

    } catch (error) {
        res.status(500).json({ error: 'Fallo general en la consulta híbrida', detalle: error.message });
    }
});

// --- ENDPOINT 2: Registro con Stock Inicial en NoSQL (POST /api/productos) ---
app.post('/api/productos', async (req, res) => {
    try {
        console.log('\n🍦 Recibiendo nuevo producto para el catálogo de MongoDB...');
        const nuevoProducto = req.body;

        // Sanitización y valores por defecto empresariales
        nuevoProducto.precio = parseFloat(nuevoProducto.precio) || 0;
        nuevoProducto.stock = parseInt(nuevoProducto.stock) || 50; // Stock por defecto si no viene

        if (nuevoProducto.precio <= 0 || nuevoProducto.stock < 0) {
            return res.status(400).json({ error: 'Valores inválidos', detalle: 'El precio y el stock deben ser números positivos.' });
        }
        
        const resultado = await bodegaMongo.collection('productos').insertOne(nuevoProducto);
        
        res.status(201).json({
            mensaje: 'Producto indexado correctamente en NoSQL.',
            id_generado_mongodb: resultado.insertedId,
            estructura_almacenada: nuevoProducto
        });
    } catch (error) {
        res.status(500).json({ error: 'Fallo al escribir en MongoDB', detalle: error.message });
    }
});

// --- ENDPOINT 3: Compra Avanzada (Transacciones, Sincronización de Stock y Validaciones) ---
app.post('/api/comprar', async (req, res) => {
    // Iniciamos un cliente de conexión en Postgres para control estricto de rollbacks
    const clientPostgres = await poolPostgres.connect();
    
    try {
        const { usuario_id, producto_id_mongo, cantidad, precio } = req.body;
        console.log('\n🛍️ Iniciando proceso de Compra Sincronizada...');

        const cantRequerida = parseInt(cantidad);
        const precioProd = parseFloat(precio);

        // 1. VALIDACIÓN DE SEGURIDAD INTERNA:
        if (cantRequerida <= 0 || precioProd <= 0) {
            return res.status(400).json({ error: 'Fraude o error de datos', detalle: 'Cantidad o precio no válidos.' });
        }

        // 2. VERIFICACIÓN DE INVENTARIO EN MONGODB:
        const producto = await bodegaMongo.collection('productos').findOne({ _id: new ObjectId(producto_id_mongo) });
        if (!producto) {
            return res.status(404).json({ error: 'Inventario fallido', detalle: 'El producto no existe en el catálogo de MongoDB.' });
        }
        if (producto.stock < cantRequerida) {
            return res.status(400).json({ 
                error: 'Sin existencias', 
                detalle: `Stock insuficiente en bodega. Solicitado: ${cantRequerida}, Disponible: ${producto.stock}` 
            });
        }

        const totalFacturaCalculado = cantRequerida * precioProd;

        // 3. ENTRANDO A ZONA TRANSACCIONAL EN POSTGRESQL
        await clientPostgres.query('BEGIN');

        // Insertar cabecera del pedido
        const nuevoPedido = await clientPostgres.query(
            `INSERT INTO pedidos (usuario_id, total, estado) VALUES ($1, $2, 'Procesado') RETURNING pedido_id;`,
            [usuario_id || 1, totalFacturaCalculado]
        );
        const pedidoIdGenerado = nuevoPedido.rows[0].pedido_id;

        // Insertar desglose del detalle amarrando el ID de Mongo
        await clientPostgres.query(
            `INSERT INTO detalles_pedido (pedido_id, producto_id, cantidad, precio_unitario) VALUES ($1, $2, $3, $4);`,
            [pedidoIdGenerado, producto_id_mongo, cantRequerida, precioProd]
        );

        // 4. SINCRONIZACIÓN DE STOCK EN MONGODB (Se descuentan las unidades compradas)
        const resultadoStock = await bodegaMongo.collection('productos').updateOne(
            { _id: new ObjectId(producto_id_mongo) },
            { $inc: { stock: -cantRequerida } } // Operador atómico de decremento
        );

        // Si por alguna razón extraña MongoDB no actualizó, forzamos cancelación de Postgres
        if (resultadoStock.modifiedCount === 0) {
            throw new Error('No se pudo actualizar el inventario físico en la bodega NoSQL.');
        }

        // Si ambas operaciones fueron exitosas, guardamos definitivamente en Postgres
        await clientPostgres.query('COMMIT');
        console.log(`✅ COMPRA COMPLETA: Pedido N° ${pedidoIdGenerado}. Stock de Mongo actualizado (-${cantRequerida}).`);

        res.json({
            mensaje: '🛒 ¡Compra procesada y stock sincronizado con éxito!',
            pedido_id_generado_sql: pedidoIdGenerado,
            producto_asociado_nosql: producto_id_mongo,
            unidades_compradas: cantRequerida,
            monto_total: totalFacturaCalculado
        });

    } catch (error) {
        // MANEJO TRANSACCIONAL: Si algo falló en el proceso, deshacemos lo de Postgres
        await clientPostgres.query('ROLLBACK');
        console.error('❌ CRÍTICO - COMPRA ABORTADA (Rollback aplicado):', error.message);
        res.status(500).json({ error: 'La transacción falló. Bases de datos protegidas.', detalle: error.message });
    } finally {
        // Liberamos el cliente de Postgres para evitar fugas de memoria
        clientPostgres.release();
    }
});

// =========================================================================
// 4. ARRANQUE E INICIALIZACIÓN DEL PROCESO
// =========================================================================
async function iniciarServidor() {
    await conectarBodega();
    app.listen(PORT, () => {
        console.log(`🚀 Servidor de E-Commerce Híbrido Profesional corriendo en: http://localhost:${PORT}`);
    });
}

iniciarServidor();